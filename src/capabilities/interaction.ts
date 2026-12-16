/**
 * B10 pickup of one caller-identified drop.
 *
 * The drop must be currently observed with a known item identity. Land
 * approach delegates to B09; pickup completion requires both the entity
 * disappearing from current observation and a matching inventory increase.
 * Seeing a drop is not a pickup, and an unreadable inventory is not zero.
 */

import {
  buildMeleeHitCandidates,
  isNonAttackableEntity,
  MELEE_PLAYER_EYE_HEIGHT,
  MELEE_REACH,
} from "../actions/primitives.ts";
import { finiteNumber, isRecord, normalizeYaw } from "../actions/targets.ts";
import { matchesSpatialMobOverviewQuery } from "../spatial/semantics.ts";
import type { MinecraftBlockReadFact } from "../perception/blocks.ts";
import { isCarriedEdibleItem, summarizeCarriedEdibleItems } from "../perception/food.ts";
import type {
  MinecraftBlockPosition,
  MinecraftObservationSnapshot,
} from "../perception/snapshot.ts";
import type { MinecraftTravelRequest } from "../navigation/types.ts";
import type {
  MinecraftObserveEntitiesRequest,
  MinecraftObserveEntitiesResult,
  MinecraftCapabilityActionRef,
  MinecraftCapabilityStatus,
  MinecraftCapabilityVec3,
  MinecraftEngageEntityRequest,
  MinecraftEngageEntityResult,
  MinecraftEngageTargetOutcome,
  MinecraftEngageTargetSpec,
  MinecraftFishOnceRequest,
  MinecraftFishOnceResult,
  MinecraftHoldItemRequest,
  MinecraftHoldItemResult,
  MinecraftPickupRequest,
  MinecraftPickupResult,
  MinecraftPlayerEquipment,
  MinecraftPlayerStatusResult,
} from "./types.ts";
import {
  actionIsUnknown,
  actionRef,
  mapActionReceiptStatus,
  mapNavigationStatus,
  assertBlockPosition,
  boundedInteger,
  boundedNumber,
  capabilityResultBase,
  capabilityScopeCurrent,
  createCapabilityContext,
  dispatchBlocker,
  distance,
  finiteVec3,
  nonEmptyString,
  rewriteNavEditAuthorizationHint,
  sleep,
  yawToward,
} from "./common.ts";
import type { MinecraftCapabilityContext } from "./common.ts";
import type { MinecraftCapabilityDependencies } from "./types.ts";
import { OBSERVED_ENTITY_TYPES } from "./types.ts";
import {
  booleanValue,
  entityById,
  entityMatchesName,
  entityViews,
  feetOf,
  healthOf,
  heldItemOf,
  inventoryCounts,
  type MinecraftEntityView,
  jsonValue,
  numberValue,
  oxygenOf,
  stringValue,
  observationOf,
  isLavaBlock,
  isPassableBlock,
  isSupportBlock,
  isWaterBlock,
  usableInventoryCapacityFor,
} from "./observe.ts";


const PICKUP_MIN_CAPTURE_RADIUS = 16;
const PICKUP_DEFAULT_CAPTURE_RADIUS = 32;
const PICKUP_MAX_CAPTURE_RADIUS = 64;
const PICKUP_MAX_ENTITIES = 128;

function pickupSnapshotOptions(
  request: MinecraftPickupRequest
): { readonly radius: number; readonly maxEntities: number } {
  const maxDistance = request.budget?.maxDistance;
  const radius =
    typeof maxDistance === "number" && Number.isFinite(maxDistance) && maxDistance > 0
      ? Math.min(
          PICKUP_MAX_CAPTURE_RADIUS,
          Math.max(PICKUP_MIN_CAPTURE_RADIUS, Math.ceil(maxDistance))
        )
      : PICKUP_DEFAULT_CAPTURE_RADIUS;
  return { radius, maxEntities: PICKUP_MAX_ENTITIES };
}

function outsidePickupReach(feet: MinecraftCapabilityVec3, drop: MinecraftCapabilityVec3): boolean {
  // Intersect the 0.25-wide/tall item with the standing player's
  // 0.6 x 1.8 x 0.6 box expanded by (1, 0.5, 1) for pickup.
  const horizontalReach = 0.3 + 1 + 0.125;
  return Math.abs(feet.x - drop.x) >= horizontalReach ||
    Math.abs(feet.z - drop.z) >= horizontalReach ||
    feet.y - 0.5 >= drop.y + 0.25 ||
    feet.y + 1.8 + 0.5 <= drop.y;
}

export async function pickup(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftPickupRequest
): Promise<MinecraftPickupResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const diagnostics: string[] = [];
  const actions: ReturnType<typeof actionRef>[] = [];
  let navigationCalled = false;

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      item: string | null;
      collected: number | null;
      pickupObserved: boolean | null;
      position: MinecraftCapabilityVec3 | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftPickupResult {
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
      entityId: request.entityId,
      item: fields.item,
      collected: fields.collected,
      pickupObserved: fields.pickupObserved,
      position: fields.position,
    });
  }

  try {
    if (!Number.isInteger(request.entityId)) {
      throw new TypeError("entityId must be an integer");
    }
    const delegationId = nonEmptyString(request.delegationId, "delegationId");
    const confirmMs = boundedInteger(request.confirmMs, "confirmMs", 500, 5000, 1500);
    const snapshotOptions = pickupSnapshotOptions(request);
    before = deps.body.captureSnapshot(snapshotOptions);
    const entity = entityById(before, request.entityId);
    if (entity === null || entity.position === null) {
      return finish(
        "blocked",
        "drop_not_observed",
        `drop entity ${request.entityId} is not currently visible within ${snapshotOptions.radius}m (it may be beyond ${snapshotOptions.radius}m, occluded behind terrain/foliage, despawned, or already collected — compare your inventory count against before the drop, or move closer to the drop coordinates and re-observe before assuming it was collected)`,
        {
          item: null,
          collected: null,
          pickupObserved: null,
          position: finiteVec3(entity?.position),
        },
        before
      );
    }
    if (entity.item === null) {
      return finish("blocked", "drop_identity_unknown", "the observed entity has no readable dropped-item identity", {
        item: null, collected: null, pickupObserved: null, position: entity.position,
      }, before);
    }
    const item = entity.item.name;
    const navigation = deps.navigation;
    if (navigation === undefined) {
      return finish("unavailable", "navigation_unavailable", "pickup requires the B09 navigation coordinator", {
        item, collected: null, pickupObserved: null, position: entity.position,
      }, before);
    }
    const inventoryBefore = inventoryCounts(before);
    if (inventoryBefore === null) {
      return finish("blocked", "inventory_unreadable", "the inventory cannot be read before pickup; no causal claim is possible", {
        item, collected: null, pickupObserved: null, position: entity.position,
      }, before);
    }
    const beforeCount = inventoryBefore.get(item) ?? 0;
    const capacityBefore = usableInventoryCapacityFor(before, item);
    if (
      capacityBefore !== null &&
      capacityBefore.emptyUsable === 0 &&
      !capacityBefore.hasPartialStack
    ) {
      return finish(
        "blocked",
        "inventory_full",
        `cannot pick up ${item}: player inventory (slots 9..44) has 0 empty slots and no partial ${item} stack (a new stackable item needs 1 empty slot for up to 64/16)`,
        { item, collected: 0, pickupObserved: false, position: entity.position },
        before
      );
    }

    const blockedBeforeNavigation = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
    if (blockedBeforeNavigation !== null) {
      return finish(blockedBeforeNavigation.status, blockedBeforeNavigation.stopReason, "pickup stopped before the navigation dispatch", {
        item, collected: null, pickupObserved: null, position: entity.position,
      }, before);
    }
    const dropCell = {
      x: Math.floor(entity.position.x),
      y: Math.floor(entity.position.y),
      z: Math.floor(entity.position.z),
    };
    const dropEnvReads = deps.body.readBlocks([
      dropCell,
      { x: dropCell.x, y: dropCell.y - 1, z: dropCell.z },
    ]).facts;
    const dropCellFact = dropEnvReads[0];
    const belowDropFact = dropEnvReads[1];
    const dropCellIsWater = dropCellFact !== undefined && isWaterBlock(dropCellFact);
    const dropAboveWater =
      !dropCellIsWater &&
      dropCellFact !== undefined &&
      isPassableBlock(dropCellFact) &&
      !isLavaBlock(dropCellFact) &&
      belowDropFact !== undefined &&
      isWaterBlock(belowDropFact);
    const dropInWater = dropCellIsWater || dropAboveWater;
    let shoreTarget: MinecraftCapabilityVec3 | null = null;
    if (dropInWater) {
      const waterY = dropCellIsWater ? dropCell.y : dropCell.y - 1;
      const shoreOffsets: readonly (readonly [number, number])[] = [
        [-1, 0], [1, 0], [0, -1], [0, 1],
        [-1, -1], [-1, 1], [1, -1], [1, 1],
      ];
      // Probe 8 neighbor columns x 3 vertical cells (floor, feet, head) = 24 <= 32 block reads.
      const probeCells = shoreOffsets.flatMap(([dx, dz]) => [
        { x: dropCell.x + dx, y: waterY, z: dropCell.z + dz },
        { x: dropCell.x + dx, y: waterY + 1, z: dropCell.z + dz },
        { x: dropCell.x + dx, y: waterY + 2, z: dropCell.z + dz },
      ]);
      const probeFacts = deps.body.readBlocks(probeCells).facts;
      const beforeFeet = feetOf(before);
      const candidates: Array<{
        readonly cell: MinecraftCapabilityVec3;
        readonly dropDist: number;
        readonly selfDist: number;
      }> = [];
      for (let i = 0; i < shoreOffsets.length; i += 1) {
        const floorFact = probeFacts[i * 3];
        const feetFact = probeFacts[i * 3 + 1];
        const headFact = probeFacts[i * 3 + 2];
        if (
          floorFact === undefined ||
          feetFact === undefined ||
          headFact === undefined ||
          !isSupportBlock(floorFact) ||
          isWaterBlock(floorFact) ||
          isLavaBlock(floorFact) ||
          !isPassableBlock(feetFact) ||
          isWaterBlock(feetFact) ||
          isLavaBlock(feetFact) ||
          !isPassableBlock(headFact) ||
          isWaterBlock(headFact) ||
          isLavaBlock(headFact)
        ) {
          continue;
        }
        const [dx, dz] = shoreOffsets[i]!;
        const cell = { x: dropCell.x + dx, y: waterY + 1, z: dropCell.z + dz };
        const standPos = { x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 };
        if (outsidePickupReach(standPos, entity.position)) continue;
        candidates.push({
          cell,
          dropDist: Math.hypot(standPos.x - entity.position.x, standPos.z - entity.position.z),
          selfDist:
            beforeFeet === null
              ? 0
              : Math.hypot(standPos.x - beforeFeet.x, standPos.z - beforeFeet.z),
        });
      }
      candidates.sort((left, right) => left.dropDist - right.dropDist || left.selfDist - right.selfDist);
      shoreTarget = candidates[0]?.cell ?? null;
      if (shoreTarget === null && (beforeFeet === null || outsidePickupReach(beforeFeet, entity.position))) {
        return finish(
          "blocked",
          "drop_in_water",
          `drop ${item} at (${dropCell.x},${dropCell.y},${dropCell.z}) is floating in water with no standable dry shore within pickup reach; move closer via move.swim (mode="water_point") or boat to collect it`,
          { item, collected: 0, pickupObserved: false, position: entity.position },
          before
        );
      }
    }
    const defaultPickupBudget = {
      maxWallTimeMs: 15_000,
    };
    const approach: MinecraftTravelRequest = {
      delegationId,
      target: {
        kind: "cell",
        position: shoreTarget ?? dropCell,
      },
      // An adjacent stance can collect drops on non-standable ledges; a verified dry shore cell uses exact footing.
      arrival: shoreTarget === null ? { kind: "near", radius: 1.25, metric: "3d" } : { kind: "exact" },
      allowedModes: ["walk", "step", "drop", "jump"],
      budget: request.budget ?? defaultPickupBudget,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    };
    const travel = async (leg: MinecraftTravelRequest) => {
      const result = await navigation.travelTo(leg);
      actions.push(...result.actions.map(actionRef));
      const snapshot = deps.body.captureSnapshot(snapshotOptions);
      return { result, snapshot, blocker: dispatchBlocker(context, request.signal, undefined, true) };
    };
    const skipNavWaterWithinReach = dropInWater && shoreTarget === null;
    let afterNav: MinecraftObservationSnapshot = before;
    if (!skipNavWaterWithinReach) {
      navigationCalled = true;
      const approachStart = context.now();
      let leg = await travel(approach);
      const feet = feetOf(leg.snapshot);
      const observedDrop = entityById(leg.snapshot, request.entityId);
      const drop = observedDrop?.position;
      if (
        leg.blocker === null && leg.result.status === "ARRIVED" &&
        feet && drop && observedDrop.item?.name === item && outsidePickupReach(feet, drop)
      ) {
        if (dropInWater) {
          return finish(
            "blocked",
            "drop_in_water",
            `drop ${item} at (${Math.floor(drop.x)},${Math.floor(drop.y)},${Math.floor(drop.z)}) drifted out of pickup reach in water; move closer via move.swim (mode="water_point") or boat to collect it`,
            { item, collected: 0, pickupObserved: false, position: drop },
            leg.snapshot
          );
        }
        const { limits, used, remaining } = leg.result.budget;
        const budget = {
          maxWallTimeMs: Math.min(remaining.wallTimeMs, limits.maxWallTimeMs - (context.now() - approachStart)),
          maxDistance: remaining.distance,
          maxSegments: remaining.segments,
          maxActions: remaining.actions,
          maxSearchRuns: remaining.searchRuns,
          maxSearchNodes: limits.maxSearchNodes - used.searchNodes,
          maxSearchEdges: limits.maxSearchEdges - used.searchEdges,
          maxSurfaceReads: limits.maxSurfaceReads - used.surfaceReads,
          maxSections: limits.maxSections - used.sectionsPrepared,
          maxVerifications: remaining.verifications,
          maxFrontierProbes: remaining.frontierProbes,
          maxReplans: limits.maxReplans - used.replans,
          perSegmentTimeoutMs: limits.perSegmentTimeoutMs,
        };
        const exhausted = Object.entries(budget).find(([field, value]) => field !== "perSegmentTimeoutMs" && value <= 0);
        if (exhausted !== undefined) {
          return finish("partial", exhausted[0], `drop is outside pickup reach and the approach exhausted ${exhausted[0]}`, {
            item, collected: 0, pickupObserved: false, position: feet,
          }, leg.snapshot);
        }
        leg = await travel({
          ...approach,
          delegationId: `${delegationId}:exact`,
          target: { kind: "cell", position: { x: Math.floor(drop.x), y: Math.floor(drop.y), z: Math.floor(drop.z) } },
          arrival: { kind: "exact" },
          budget,
        });
      }
      const { result: navigationResult, snapshot: navSnapshot, blocker: postNavigation } = leg;
      afterNav = navSnapshot;
      if (postNavigation !== null) {
        return finish(postNavigation.status, postNavigation.stopReason, "pickup stopped after navigation: the delegation is no longer current", {
          item, collected: null, pickupObserved: null, position: feetOf(afterNav) ?? finiteVec3(navigationResult.lastPosition) ?? feetOf(before),
        }, afterNav);
      }
      if (navigationResult.status !== "ARRIVED") {
        if (entityById(afterNav, request.entityId) === null) {
          const inventoryAfterNav = inventoryCounts(afterNav);
          if (inventoryAfterNav !== null) {
            const delta = (inventoryAfterNav.get(item) ?? 0) - beforeCount;
            if (delta > 0) {
              return finish(
                "completed",
                null,
                `pickup observed the ${item} drop disappear and ${delta} item(s) appear in the inventory during approach`,
                {
                  item,
                  collected: delta,
                  pickupObserved: true,
                  position: feetOf(afterNav) ?? finiteVec3(navigationResult.lastPosition),
                },
                afterNav
              );
            }
          }
        }
        const detailMatch = navigationResult.summary.match(/; detail=.+$/);
        const navDetail =
          detailMatch === null
            ? ""
            : rewriteNavEditAuthorizationHint(detailMatch[0], "item.pickup");
        const target = navigationResult.originalTarget.position;
        return finish(
          mapNavigationStatus(navigationResult.status),
          navigationResult.stopReason,
          `pickup approach ${navigationResult.status}: ${navigationResult.stopReason} (drop ${item} at (${target.x},${target.y},${target.z}))${navDetail}`,
          {
            item,
            collected: null,
            pickupObserved: null,
            position: finiteVec3(navigationResult.lastPosition),
          },
          afterNav
        );
      }
    }

    const deadline = context.now() + confirmMs;
    let last = afterNav;
    let lastPositionVec = feetOf(last);
    while (context.now() < deadline) {
      if (request.signal?.aborted) {
        return finish("cancelled", "aborted", "pickup confirmation was cancelled", {
          item, collected: null, pickupObserved: null, position: lastPositionVec,
        }, last);
      }
      if (!capabilityScopeCurrent(context)) {
        return finish("unknown", "scope_changed", "the environment changed during pickup confirmation", {
          item, collected: null, pickupObserved: null, position: lastPositionVec,
        }, last);
      }
      await sleep(200, request.signal);
      const candidate = deps.body.captureSnapshot(snapshotOptions);
      const postWait = dispatchBlocker(context, request.signal, deadline, true);
      if (postWait !== null) {
        if (postWait.stopReason === "timeout") break;
        return finish(postWait.status, postWait.stopReason, "pickup stopped while waiting: the delegation is no longer current", {
          item, collected: null, pickupObserved: null, position: lastPositionVec,
        }, last);
      }
      last = candidate;
      lastPositionVec = feetOf(last);
      const stillThere = entityById(last, request.entityId);
      if (stillThere !== null) continue;
      const inventoryAfter = inventoryCounts(last);
      if (inventoryAfter === null) {
        return finish("unknown", "pickup_unverified", "the drop entity is gone but the inventory increase cannot be read", {
          item, collected: null, pickupObserved: null, position: lastPositionVec,
        }, last);
      }
      const afterCount = inventoryAfter.get(item) ?? 0;
      const delta = afterCount - beforeCount;
      if (delta > 0) {
        return finish("completed", null, `pickup observed the ${item} drop disappear and ${delta} item(s) appear in the inventory`, {
          item, collected: delta, pickupObserved: true, position: lastPositionVec,
        }, last);
      }
      return finish("partial", "no_inventory_gain", "the drop entity is no longer observed but the inventory did not increase", {
        item, collected: delta, pickupObserved: false, position: lastPositionVec,
      }, last);
    }
    const capacityAfter = usableInventoryCapacityFor(last, item);
    if (
      capacityAfter !== null &&
      capacityAfter.emptyUsable === 0 &&
      !capacityAfter.hasPartialStack
    ) {
      return finish(
        "blocked",
        "inventory_full",
        `cannot pick up ${item}: player inventory (slots 9..44) has 0 empty slots and no partial ${item} stack (a new stackable item needs 1 empty slot for up to 64/16)`,
        { item, collected: 0, pickupObserved: false, position: lastPositionVec },
        last
      );
    }
    const finalDrop = entityById(last, request.entityId);
    if (lastPositionVec && finalDrop?.position && outsidePickupReach(lastPositionVec, finalDrop.position)) {
      return finish("partial", "pickup_out_of_reach", "the selected drop is still observed outside pickup reach after the approach", {
        item, collected: 0, pickupObserved: false, position: lastPositionVec,
      }, last);
    }
    return finish("partial", "pickup_not_observed", "the drop entity was still observed at the end of the confirmation window", {
      item, collected: 0, pickupObserved: false, position: lastPositionVec,
    }, last);
  } catch (error) {
    const dispatched = navigationCalled || actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { item: null, collected: null, pickupObserved: null, position: null },
      before
    );
  }
}

/* --------------------------------------------------------------- hold item */


export async function holdItem(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftHoldItemRequest
): Promise<MinecraftHoldItemResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      heldBefore: string | null;
      heldAfter: string | null;
      resourceChanges: readonly {
        item: string;
        before: number | null;
        after: number | null;
        delta: number | null;
      }[];
      durationMs: number | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftHoldItemResult {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
      }),
      item: typeof request.item === "string" && request.item.length > 0 ? request.item : null,
      durationMs: fields.durationMs,
      heldBefore: fields.heldBefore,
      heldAfter: fields.heldAfter,
      resourceChanges: Object.freeze([...fields.resourceChanges]),
    });
  }

  try {
    const item = nonEmptyString(request.item, "item");
    const durationMs = boundedInteger(request.durationMs, "durationMs", 50, 30_000, 1000);
    before = deps.body.captureSnapshot();
    const heldBefore = heldItemOf(before).item?.name ?? null;
    const blockedBeforeHold = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
    if (blockedBeforeHold !== null) {
      return finish(blockedBeforeHold.status, blockedBeforeHold.stopReason, "holdItem stopped before the use dispatch", {
        heldBefore, heldAfter: heldBefore, resourceChanges: [], durationMs,
      }, before);
    }
    const receipt = await deps.body.actions.useItemHold({
      item,
      durationMs,
      ...(request.inventorySlot === undefined ? {} : { inventorySlot: request.inventorySlot }),
      ...(request.hand === undefined ? {} : { hand: request.hand }),
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    actions.push(actionRef(receipt));
    const after = deps.body.captureSnapshot();
    const heldAfter = heldItemOf(after).item?.name ?? null;
    const mapped = mapActionReceiptStatus(receipt);
    return finish(mapped.status, mapped.stopReason, receipt.summary, {
      heldBefore,
      heldAfter,
      resourceChanges: receipt.resourceChanges,
      durationMs,
    }, after);
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { heldBefore: null, heldAfter: null, resourceChanges: [], durationMs: null },
      before
    );
  }
}

/* ------------------------------------------------------------------- fish */

export async function fishOnce(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftFishOnceRequest
): Promise<MinecraftFishOnceResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      usePerformed: boolean;
      biteObserved?: boolean | null;
      biteSignal?: string | null;
      caughtItems?: readonly { readonly item: string; readonly count: number }[];
      bobberPos?: MinecraftBlockPosition | null;
      bobberInWater?: boolean | null;
      bobberBlock?: string | null;
      openSky?: boolean | null;
      openWater?: boolean | null;
      heldBefore: string | null;
      heldAfter: string | null;
      maxWaitMs: number | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftFishOnceResult {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
      }),
      aim: request.aim ?? null,
      usePerformed: fields.usePerformed,
      biteObserved: fields.biteObserved ?? null,
      ...(fields.biteSignal === undefined ? {} : { biteSignal: fields.biteSignal }),
      ...(fields.caughtItems === undefined ? {} : { caughtItems: Object.freeze([...fields.caughtItems]) }),
      ...(fields.bobberPos === undefined ? {} : { bobberPos: fields.bobberPos }),
      ...(fields.bobberInWater === undefined ? {} : { bobberInWater: fields.bobberInWater }),
      ...(fields.bobberBlock === undefined ? {} : { bobberBlock: fields.bobberBlock }),
      ...(fields.openSky === undefined ? {} : { openSky: fields.openSky }),
      ...(fields.openWater === undefined ? {} : { openWater: fields.openWater }),
      requestedWaitMs: fields.maxWaitMs,
      heldBefore: fields.heldBefore,
      heldAfter: fields.heldAfter,
    });
  }

  try {
    if (request.aim !== undefined) assertBlockPosition(request.aim, "aim");
    const maxWaitMs = boundedInteger(request.maxWaitMs, "maxWaitMs", 1000, 60_000, 25_000);
    before = deps.body.captureSnapshot();
    const heldBefore = heldItemOf(before).item?.name ?? null;
    const inventory = inventoryCounts(before);
    if (inventory === null) {
      return finish("blocked", "inventory_unreadable", "the fishing rod cannot be confirmed in the inventory", {
        usePerformed: false, heldBefore, heldAfter: heldBefore, maxWaitMs,
      }, before);
    }
    if ((inventory.get("fishing_rod") ?? 0) < 1) {
      return finish("blocked", "missing_item", "no fishing rod is in the inventory; no crafting is attempted", {
        usePerformed: false, heldBefore, heldAfter: heldBefore, maxWaitMs,
      }, before);
    }
    if (request.aim !== undefined) {
      const fact = deps.body.readBlocks([request.aim]).facts[0];
      if (fact.status !== "observed") {
        return finish("blocked", "aim_not_observed", "the fishing aim cell is not currently loaded", {
          usePerformed: false, heldBefore, heldAfter: heldBefore, maxWaitMs,
        }, before);
      }
      if (!isWaterBlock(fact)) {
        return finish("rejected", "aim_not_water", `the aim cell is ${fact.block ?? "unknown"}, not water`, {
          usePerformed: false, heldBefore, heldAfter: heldBefore, maxWaitMs,
        }, before);
      }
      const feet = feetOf(before);
      if (feet !== null) {
        const blockedBeforeLook = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
        if (blockedBeforeLook !== null) {
          return finish(blockedBeforeLook.status, blockedBeforeLook.stopReason, "fishing stopped before the aim dispatch", {
            usePerformed: false, heldBefore, heldAfter: heldBefore, maxWaitMs,
          }, before);
        }
        const targetPoint = {
          x: request.aim.x + 0.5,
          y: request.aim.y + 0.85,
          z: request.aim.z + 0.5,
        };
        const horiz = Math.hypot(targetPoint.x - feet.x, targetPoint.z - feet.z);
        // Compensate MC 1.20.1 bobber gravity drop (~0.03 blocks/tick^2) so
        // mid-range and tight-cell casts land on the aimed water surface.
        const gravityCompensation = Math.min(2.5, 0.02 * horiz * horiz);
        const rawPitch = Math.atan2(
          targetPoint.y + gravityCompensation - (feet.y + 1.62),
          Math.max(0.001, horiz)
        );
        const pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, rawPitch));
        const look = await deps.body.actions.look({
          yaw: yawToward(feet, targetPoint),
          pitch,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        actions.push(actionRef(look));
        if (look.status === "cancelled") {
          return finish("cancelled", look.stopReason ?? "aborted", "fishing was cancelled before the cast", {
            usePerformed: false, heldBefore, heldAfter: heldBefore, maxWaitMs,
          }, null);
        }
        if (actionIsUnknown(look)) {
          return finish("unknown", "look_unknown", "the fishing aim outcome is unknown", {
            usePerformed: false, heldBefore, heldAfter: heldBefore, maxWaitMs,
          }, null);
        }
      }
    }
    const blockedBeforeCast = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
    if (blockedBeforeCast !== null) {
      return finish(blockedBeforeCast.status, blockedBeforeCast.stopReason, "fishing stopped before the cast dispatch", {
        usePerformed: false, heldBefore, heldAfter: heldBefore, maxWaitMs,
      }, before);
    }
    if (deps.body.actions.fishCast !== undefined) {
      const receipt = await deps.body.actions.fishCast({
        maxWaitMs,
        timeoutMs: maxWaitMs + 6_000,
        ...(request.inventorySlot === undefined ? {} : { inventorySlot: request.inventorySlot }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      actions.push(actionRef(receipt));
      const after = deps.body.captureSnapshot();
      const heldAfter = heldItemOf(after).item?.name ?? null;
      const mapped = mapActionReceiptStatus(receipt);
      const rawFish = receipt.observedEffects.find((e) => e.kind === "fishing.result")?.observed;
      const fishRecord = isRecord(rawFish) ? rawFish : null;
      const biteObserved = typeof fishRecord?.biteObserved === "boolean" ? fishRecord.biteObserved : null;
      const biteSignal = typeof fishRecord?.biteSignal === "string" ? fishRecord.biteSignal : null;
      const rawBobberPos = isRecord(fishRecord?.bobberPos) ? fishRecord.bobberPos : null;
      const bobberPos =
        rawBobberPos !== null &&
        typeof rawBobberPos.x === "number" && Number.isInteger(rawBobberPos.x) &&
        typeof rawBobberPos.y === "number" && Number.isInteger(rawBobberPos.y) &&
        typeof rawBobberPos.z === "number" && Number.isInteger(rawBobberPos.z)
          ? Object.freeze({ x: rawBobberPos.x, y: rawBobberPos.y, z: rawBobberPos.z })
          : null;
      const bobberInWater = typeof fishRecord?.bobberInWater === "boolean" ? fishRecord.bobberInWater : null;
      const bobberBlock = typeof fishRecord?.bobberBlock === "string" ? fishRecord.bobberBlock : null;
      const openSky = typeof fishRecord?.openSky === "boolean" ? fishRecord.openSky : null;
      const openWater = typeof fishRecord?.openWater === "boolean" ? fishRecord.openWater : null;
      const receiptCaught = Array.isArray(fishRecord?.caughtItems)
        ? fishRecord.caughtItems.flatMap((entry) =>
            isRecord(entry) && typeof entry.item === "string" && typeof entry.count === "number" && entry.count > 0
              ? [Object.freeze({ item: entry.item, count: entry.count })]
              : []
          )
        : [];
      const afterInventory = inventoryCounts(after);
      let caughtItems = receiptCaught;
      if (caughtItems.length === 0 && biteObserved === true && afterInventory !== null) {
        const snapshotCaught: Array<{ readonly item: string; readonly count: number }> = [];
        for (const [name, afterCount] of afterInventory.entries()) {
          if (name === "fishing_rod") continue;
          const delta = afterCount - (inventory.get(name) ?? 0);
          if (delta > 0) snapshotCaught.push(Object.freeze({ item: name, count: delta }));
        }
        caughtItems = snapshotCaught;
      }
      const usePerformed =
        receipt.status === "completed" ||
        (receipt.status === "partial" &&
          (receipt.stopReason === "no_bite" ||
            receipt.stopReason === "bobber_lost" ||
            receipt.stopReason === "bobber_not_in_water"));
      return finish(
        mapped.status,
        mapped.stopReason,
        receipt.summary,
        {
          usePerformed,
          biteObserved,
          biteSignal,
          caughtItems,
          ...(bobberPos === null ? {} : { bobberPos }),
          ...(bobberInWater === null ? {} : { bobberInWater }),
          ...(bobberBlock === null ? {} : { bobberBlock }),
          ...(openSky === null ? {} : { openSky }),
          ...(openWater === null ? {} : { openWater }),
          heldBefore,
          heldAfter,
          maxWaitMs,
        },
        after
      );
    }
    const receipt = await deps.body.actions.useItemHold({
      item: "fishing_rod",
      durationMs: maxWaitMs,
      timeoutMs: maxWaitMs + 5000,
      ...(request.inventorySlot === undefined ? {} : { inventorySlot: request.inventorySlot }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    actions.push(actionRef(receipt));
    const after = deps.body.captureSnapshot();
    const heldAfter = heldItemOf(after).item?.name ?? null;
    const mapped = mapActionReceiptStatus(receipt);
    if (mapped.status === "completed") {
      return finish(
        "partial",
        "bite_not_observable",
        "the bounded cast completed, but this adapter has no bite sensor; no catch is claimed",
        { usePerformed: true, biteObserved: null, heldBefore, heldAfter, maxWaitMs },
        after
      );
    }
    return finish(mapped.status, mapped.stopReason, receipt.summary, {
      usePerformed: receipt.status === "completed",
      biteObserved: null,
      heldBefore,
      heldAfter,
      maxWaitMs,
    }, after);
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { usePerformed: false, heldBefore: null, heldAfter: null, maxWaitMs: null },
      before
    );
  }
}

export function observeEntities(
  deps: MinecraftCapabilityDependencies,
  { filterType = "all", nameContains = "", maxDistance = 32, limit = 16 }: MinecraftObserveEntitiesRequest
): MinecraftObserveEntitiesResult {
  const context = createCapabilityContext(deps.body, deps);
  const empty = { playerPosition: null, dimension: null, totalObserved: null, truncated: null, entities: [] };
  if (!OBSERVED_ENTITY_TYPES.includes(filterType) || typeof nameContains !== "string" || nameContains.length > 128 ||
      !Number.isFinite(maxDistance) || maxDistance < 1 || maxDistance > 96 ||
      !Number.isInteger(limit) || limit < 1 || limit > 32) {
    return { ...empty, ...capabilityResultBase(context, { status: "rejected", stopReason: "invalid_input",
      summary: "Invalid entity observation filter, distance or limit", beforeCaptureId: null, afterCaptureId: null, actions: [] }) };
  }
  const snapshotRadius = Math.min(64, Math.max(16, Math.ceil(maxDistance)));
  const snapshotMaxEntities = 128;
  const snapshot = deps.body.captureSnapshot({
    includeNotableBlocks: false, radius: snapshotRadius, maxEntities: snapshotMaxEntities,
  });
  const capture = { beforeCaptureId: snapshot.captureId, afterCaptureId: snapshot.captureId, actions: [] };
  if (snapshot.onlineState !== "online") {
    return { ...empty, ...capabilityResultBase(context, { ...capture, status: "unknown",
      stopReason: snapshot.onlineState === "unknown" ? "connection_unknown" : "offline",
      summary: `Cannot observe live entities while the connection is ${snapshot.onlineState}` }) };
  }
  // entityViews supplies only current snapshot facts, ordered by distance then numeric id.
  const observed = entityViews(snapshot);
  const entityCap = snapshot.scope?.maxEntities ?? snapshotMaxEntities;
  const totalInRadius = numberValue(snapshot, "world.entities.count");
  const entityCapReached = totalInRadius !== null
    ? totalInRadius > observed.length
    : snapshot.scope?.truncated === true && observed.length >= entityCap;
  const needle = nameContains.toLowerCase();
  const matches = observed.flatMap<MinecraftObserveEntitiesResult["entities"][number]>((entity) => {
    if (entity.position === null || entity.distance === null || entity.distance > maxDistance ||
        !(entity.name ?? "").toLowerCase().includes(needle)) return [];
    let type: MinecraftObserveEntitiesResult["entities"][number]["type"] = "other";
    if (entity.item !== null || entity.name === "item" || entity.type === "item") type = "item";
    else if (entity.category === "Hostile mobs" || entity.type === "hostile") type = "hostile";
    else if (entity.category === "Passive mobs" || ["passive", "animal", "ambient", "water_creature"].includes(entity.type ?? "")) type = "passive";
    else if (entity.type === "player") type = "player";
    if (filterType !== "all" && type !== filterType) return [];
    return [{
      entityId: Number(entity.entityId), name: entity.name ?? "unknown", type,
      position: entity.position, distance: entity.distance,
      ...(entity.item && { itemName: entity.item.name }),
      ...(entity.barrier === undefined ? {} : { barrier: entity.barrier }),
      ...(entity.baby === undefined ? {} : { baby: entity.baby }),
      ...(entity.offHandItem === undefined ? {} : { offHandItem: entity.offHandItem }),
      ...(entity.mainHandItem === undefined ? {} : { mainHandItem: entity.mainHandItem }),
    }];
  });
  const entities = matches.slice(0, limit);
  const playerPosition = feetOf(snapshot);
  const dimension = snapshot.dimension === "unknown" ? null : snapshot.dimension;
  // Remembered end crystals are entity anchors, not live entity samples. They
  // add evidence to the summary only; `entities[]` stays live-observed.
  let rememberedTag = "";
  if (playerPosition !== null && dimension !== null &&
      (filterType === "all" || filterType === "other") &&
      "end_crystal".includes(needle)) {
    const remembered = (deps.spatial?.listRememberedEndCrystals?.(dimension) ?? [])
      .flatMap((crystal) => {
        const distanceToCrystal = distance(playerPosition, crystal.position);
        if (distanceToCrystal > Math.max(maxDistance, 96)) return [];
        const representedLive = matches.some((entity) =>
          (entity.name === "end_crystal" || entity.name === "ender_crystal") &&
          distance(entity.position, crystal.position) <= 2.5
        );
        return representedLive ? [] : [{ crystal, distanceToCrystal }];
      })
      .sort((left, right) => left.distanceToCrystal - right.distanceToCrystal)
      .slice(0, 10);
    if (remembered.length > 0) {
      rememberedTag = "; remembered_end_crystals (spatial memory, not currently in live sight, <=96m): [" +
        remembered.map(({ crystal, distanceToCrystal }) => {
          const noteTag = crystal.note === undefined ? "" : ` [${crystal.note}]`;
          const { x, y, z } = crystal.position;
          return `end_crystal@(${x},${y},${z}) ${distanceToCrystal.toFixed(1)}m${noteTag}`;
        }).join(", ") + "]";
    }
  }
  // Remembered passive/village mobs in spatial memory are not live entity samples.
  // Surface only species counts outside current live matches in `summary` so
  // `entities[]` stays purely live-observed.
  let rememberedMobsTag = "";
  const shouldCheckRememberedMobs =
    dimension !== null &&
    typeof deps.spatial?.summarizeTrackedMobs === "function" &&
    (filterType === "passive" ||
      (filterType === "all" &&
        (needle.length > 0 || !matches.some((entity) => entity.type === "passive"))) ||
      (filterType === "other" && needle.length > 0));
  if (shouldCheckRememberedMobs) {
    const overviewNeedle = needle.length > 0 && matchesSpatialMobOverviewQuery(needle);
    const liveCounts = new Map<string, number>();
    for (const entity of matches) {
      const bare = entity.name.toLowerCase().replace(/^minecraft:/, "");
      liveCounts.set(bare, (liveCounts.get(bare) ?? 0) + 1);
    }
    const rememberedMobs = deps.spatial!.summarizeTrackedMobs!(dimension).flatMap(
      ({ label, count }) => {
        const bare = label.toLowerCase().replace(/^minecraft:/, "");
        if (needle.length > 0 && !overviewNeedle && !bare.includes(needle)) {
          return [];
        }
        const outsideCount = count - (liveCounts.get(bare) ?? 0);
        return outsideCount > 0 ? [{ label: bare, count: outsideCount }] : [];
      }
    );
    if (rememberedMobs.length > 0) {
      const shown = rememberedMobs
        .slice(0, 6)
        .map(({ label, count }) => `${label}=${count}`);
      if (rememberedMobs.length > shown.length) {
        shown.push(`+${rememberedMobs.length - shown.length} more`);
      }
      rememberedMobsTag =
        `; remembered_mobs (spatial memory outside live matches; query coords via spatial.query): [${shown.join(", ")}]`;
    }
  }
  let samplingNote = "";
  if (entityCapReached) {
    samplingNote = observed.length >= entityCap
      ? `. Snapshot entity cap ${entityCap} reached`
      : `. Snapshot sampled ${observed.length} of ${totalInRadius} entities before filtering`;
  }
  const preview = entities.slice(0, 8).map((entity) => {
    const label = entity.type === "item" && entity.itemName ? `item(${entity.itemName})` : entity.name;
    const { x, y, z } = entity.position;
    const leashedTo = stringValue(snapshot, `entity.${entity.entityId}.leashed_to`);
    const leashTag = leashedTo === null ? "" : `(leashed_to=${leashedTo})`;
    const barrier = entity.barrier;
    const barrierTag = barrier === undefined
      ? ""
      : ` [behind=${barrier.label}@(${barrier.position.x},${barrier.position.y},${barrier.position.z})]`;
    const babyTag = entity.baby === true ? " [baby]" : "";
    const offHandTag = entity.offHandItem === undefined ? "" : ` [offHand=${entity.offHandItem}]`;
    return `${label}#${entity.entityId}${leashTag}${babyTag}${offHandTag} ${entity.distance.toFixed(1)}m @(${Math.floor(x)},${Math.floor(y)},${Math.floor(z)})${barrierTag}`;
  });
  if (entities.length > preview.length) preview.push(`+${entities.length - preview.length} more`);
  const summary = `Returned ${entities.length} of ${matches.length} matching entities from ${observed.length} observed` +
    ` (loaded entities within ${snapshotRadius}m, line-of-sight filter excludes observed terrain occlusion)${samplingNote}${rememberedTag}`;
  const fullSummary = preview.length === 0
    ? `${summary}${rememberedMobsTag}`
    : `${summary}: [${preview.join(", ")}]${rememberedMobsTag}`;
  return { ...capabilityResultBase(context, { ...capture, status: "completed", stopReason: null,
    summary: fullSummary }),
    playerPosition, dimension,
    totalObserved: observed.length, truncated: matches.length > entities.length, entities };
}

/** Read one capture of the player's current body, equipment and usable storage. */
export function playerStatus(deps: MinecraftCapabilityDependencies): MinecraftPlayerStatusResult {
  const context = createCapabilityContext(deps.body, deps);
  const snapshot = deps.body.captureSnapshot({ includePlayerStatus: true, includeNotableBlocks: false });
  const online = snapshot.onlineState === "unknown" ? null : snapshot.onlineState === "online";
  const floating = online ? deps.body.actions.floating : undefined;
  const emptyInventorySlots = numberValue(snapshot, "inventory.empty_usable_slots");
  const equipment = (key: string): MinecraftPlayerEquipment => {
    const obs = observationOf(snapshot, key);
    if (obs === null && key.startsWith("inventory.slot.") && emptyInventorySlots !== null) return { state: "empty" };
    if (obs?.status !== "observed" || obs.value?.type !== "json") return { state: "unknown" };
    const item = obs.value.value;
    if (item === null) return { state: "empty" };
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.count !== "number") return { state: "unknown" };
    return {
      state: "equipped", name: item.name, count: item.count,
      ...(typeof item.maxDurability === "number" && item.maxDurability > 0 ? {
        maxDurability: item.maxDurability,
        ...(typeof item.durabilityUsed === "number" ? { durabilityRemaining: Math.max(0, item.maxDurability - item.durabilityUsed) } : {}),
      } : {}),
    };
  };
  const foods = jsonValue(snapshot, "inventory.carried_edible_items", "minecraft.carried_edible_items.v1");
  const carriedEdibleItems = Array.isArray(foods) && foods.every(isCarriedEdibleItem) ? foods : null;
  const carriedFoodTotals = carriedEdibleItems !== null
    ? summarizeCarriedEdibleItems(carriedEdibleItems).totals
    : null;
  const daylightObs = observationOf(snapshot, "environment.daylight");
  const daylight =
    daylightObs?.status === "observed" && daylightObs.value?.type === "enum"
      ? daylightObs.value.value
      : null;
  const dayTicks = numberValue(snapshot, "environment.time_of_day_ticks");
  let daylightNote = "";
  if (online === true && daylight !== null) {
    if (dayTicks !== null && Number.isFinite(dayTicks)) {
      const t = ((Math.trunc(dayTicks) % 24_000) + 24_000) % 24_000;
      daylightNote = ` (daylight=${daylight}, tick=${t}/24000)`;
    } else {
      daylightNote = ` (daylight=${daylight})`;
    }
  }
  return {
    ...capabilityResultBase(context, {
      status: online === null ? "unknown" : "completed",
      stopReason: online === null ? "connection_unknown" : null,
      summary: `player.status observed connection state ${snapshot.onlineState}${daylightNote}`,
      beforeCaptureId: snapshot.captureId, afterCaptureId: snapshot.captureId, actions: [],
    }),
    ...(online && deps.body.actions.blocking !== undefined && { blocking: deps.body.actions.blocking }),
    ...(floating === undefined ? {} : { floating }),
    online, position: feetOf(snapshot), dimension: online && snapshot.dimension !== "unknown" ? snapshot.dimension : null,
    biome: online ? stringValue(snapshot, "self.biome") : null,
    health: healthOf(snapshot), maxHealth: numberValue(snapshot, "self.max_health"), food: numberValue(snapshot, "self.food"),
    saturation: numberValue(snapshot, "self.food_saturation"), oxygen: numberValue(snapshot, "self.oxygen"),
    emptyInventorySlots, carriedEdibleItems, carriedFoodTotals,
    mainHand: equipment("self.held_item"), offHand: equipment("inventory.slot.45"),
    armor: { head: equipment("inventory.slot.5"), torso: equipment("inventory.slot.6"),
      legs: equipment("inventory.slot.7"), feet: equipment("inventory.slot.8") },
  };
}

const MELEE_ENGAGE_REACH = MELEE_REACH;
const ENGAGE_APPROACH_RADIUS = 2.2;

function evaluateMeleeReach(
  feet: MinecraftCapabilityVec3,
  target: { readonly position: MinecraftCapabilityVec3; readonly height?: number; readonly width?: number },
  inWater: boolean,
  eyeSubmerged: boolean
): { readonly inRange: boolean; readonly reachDist: number } {
  const targetPos = target.position;
  const feetDist = distance(feet, targetPos);
  if (target.height !== undefined && target.height > 0) {
    const eye = {
      x: feet.x,
      y: feet.y + (inWater && eyeSubmerged ? 0.4 : MELEE_PLAYER_EYE_HEIGHT),
      z: feet.z,
    };
    const candidates = buildMeleeHitCandidates(eye, targetPos, target.height, target.width ?? null);
    const inRange = candidates.some(({ reach, limit }) => reach <= limit);
    const reachDist = Math.min(...candidates.map(({ reach }) => reach));
    return { inRange, reachDist };
  }
  let reachDist = feetDist;
  if (inWater) {
    if (!eyeSubmerged && targetPos.y < feet.y - 0.5) {
      const surfaceEyeDist = distance(
        { x: feet.x, y: feet.y + MELEE_PLAYER_EYE_HEIGHT, z: feet.z },
        targetPos
      );
      reachDist = Math.max(feetDist, surfaceEyeDist);
    } else if (targetPos.y > feet.y + 0.5) {
      const waterEyeDist = distance(
        { x: feet.x, y: feet.y + (eyeSubmerged ? 0.4 : 1.5), z: feet.z },
        targetPos
      );
      if (waterEyeDist <= MELEE_ENGAGE_REACH - 0.15) {
        reachDist = waterEyeDist;
      }
    }
  }
  return { inRange: reachDist <= MELEE_ENGAGE_REACH, reachDist };
}
const DIRECT_MELEE_CHASE_MAX_DIST = 5.5;
const DIRECT_MELEE_CHASE_MAX_DY = 1.25;
const DIRECT_MELEE_CHASE_STANDOFF = 1.9;
const DIRECT_MELEE_CHASE_MAX_STEP = 2.2;
const MAX_CONSECUTIVE_DIRECT_CHASES = 4;
const AQUATIC_MELEE_CHASE_MAX_DIST = 16;
const AQUATIC_MELEE_PULSE_MS = 500;
const AQUATIC_MELEE_MEDIUM_PULSE_MS = 280;
const AQUATIC_MELEE_CLOSE_PULSE_MS = 180;
const MAX_CONSECUTIVE_AQUATIC_CHASES = 12;
const AQUATIC_CHASE_MIN_OXYGEN = 4;
const AQUATIC_CHASE_MAX_STALLS = 2;
const MAX_STRIKE_OUT_OF_REACH_RETRIES = 2;
const COOLDOWN_CHASE_TRIGGER_DIST = 2.3;
const COOLDOWN_KNOCKBACK_SETTLE_MS = 100;
const MIN_COOLDOWN_CHASE_MS = 180;
const MELEE_SWING_COOLDOWN_MS = 600;
// Allow the five-tick activation warmup and at least two ticks of active blocking.
const MIN_SHIELD_RECOVERY_GUARD_MS = 350;
const SHIELD_GUARD_AIM_TOLERANCE_RAD = 0.35;
const MAX_ENGAGE_APPROACH_ATTEMPTS = 6;
const ENGAGE_APPROACH_MAX_WALL_TIME_MS = 1_200;
const ENGAGE_REPOSITION_MAX_WALL_TIME_MS = 2_500;
const SHIELDED_ENGAGE_APPROACH_MAX_WALL_TIME_MS = 4_500;
const APPROACH_MIN_PROGRESS_METERS = 0.15;

const DIRECT_MELEE_HAZARD_BLOCKS = new Set([
  "lava",
  "flowing_lava",
  "water",
  "flowing_water",
  "bubble_column",
  "fire",
  "soul_fire",
  "magma_block",
  "campfire",
  "soul_campfire",
  "cactus",
  "sweet_berry_bush",
  "powder_snow",
  "wither_rose",
  "cobweb",
  "pointed_dripstone",
]);

const DIRECT_MELEE_PASSABLE_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "dead_bush",
  "snow",
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
  "redstone_torch",
  "redstone_wall_torch",
  "dandelion",
  "poppy",
  "blue_orchid",
  "allium",
  "azure_bluet",
  "oxeye_daisy",
  "cornflower",
  "lily_of_the_valley",
  "sunflower",
  "lilac",
  "rose_bush",
  "peony",
  "vine",
  "glow_lichen",
  "rail",
  "powered_rail",
  "detector_rail",
  "activator_rail",
  "lever",
  "redstone_wire",
  "tripwire",
  "tripwire_hook",
]);

function isDirectMeleePassable(block: string): boolean {
  return (
    DIRECT_MELEE_PASSABLE_BLOCKS.has(block) ||
    block.endsWith("_carpet") ||
    block.endsWith("_pressure_plate") ||
    block.endsWith("_tulip") ||
    block.endsWith("_button") ||
    block.endsWith("_sign") ||
    block.endsWith("_banner")
  );
}

function isDirectMeleeSolidFloor(block: string): boolean {
  if (DIRECT_MELEE_HAZARD_BLOCKS.has(block) || isDirectMeleePassable(block)) {
    return false;
  }
  return !(
    block.endsWith("_fence") ||
    block.endsWith("_wall") ||
    block.endsWith("_fence_gate") ||
    block.endsWith("_pane") ||
    block.endsWith("_door") ||
    block.endsWith("_trapdoor") ||
    block === "iron_bars" ||
    block === "glass_pane" ||
    block === "scaffolding" ||
    block === "lily_pad"
  );
}

function isPlayerInWater(
  readBlocks: MinecraftCapabilityDependencies["body"]["readBlocks"],
  snapshot: MinecraftObservationSnapshot,
  feet: MinecraftCapabilityVec3
): boolean {
  if (booleanValue(snapshot, "self.in_water") === true) return true;
  const fact = readBlocks([
    { x: Math.floor(feet.x), y: Math.floor(feet.y + 0.15), z: Math.floor(feet.z) },
  ]).facts[0];
  return fact !== undefined && isWaterBlock(fact);
}

function isSolidAquaticBlock(fact: MinecraftBlockReadFact | undefined): fact is MinecraftBlockReadFact {
  return (
    fact !== undefined &&
    fact.status === "observed" &&
    fact.block !== null &&
    !isPassableBlock(fact) &&
    !isWaterBlock(fact)
  );
}

function isAquaticHazardBlock(fact: MinecraftBlockReadFact | undefined): fact is MinecraftBlockReadFact {
  return (
    fact !== undefined &&
    (isLavaBlock(fact) || (fact.status === "observed" && fact.block === "magma_block"))
  );
}

interface DirectMeleeWaypointPlan {
  readonly waypoint: { readonly x: number; readonly y: number; readonly z: number };
  readonly allowStepUp: boolean;
  readonly allowStepDown: boolean;
}

/**
 * Verifies a short, hazard-free straight-line melee step (<= 5.5m, flat or
 * single-block step) using observed local blocks so knockback recovery does
 * not stop to invoke full A* navigation on every swing.
 */
function planDirectMeleeWaypoint(
  readBlocks: MinecraftCapabilityDependencies["body"]["readBlocks"],
  feet: MinecraftCapabilityVec3,
  targetPos: MinecraftCapabilityVec3
): DirectMeleeWaypointPlan | null {
  const dx = targetPos.x - feet.x;
  const dz = targetPos.z - feet.z;
  const horiz = Math.hypot(dx, dz);
  const dist3d = distance(feet, targetPos);
  if (
    horiz <= 0.4 ||
    dist3d > DIRECT_MELEE_CHASE_MAX_DIST ||
    Math.abs(targetPos.y - feet.y) > DIRECT_MELEE_CHASE_MAX_DY
  ) {
    return null;
  }
  const stepDist = Math.min(
    Math.max(0.5, horiz - DIRECT_MELEE_CHASE_STANDOFF),
    DIRECT_MELEE_CHASE_MAX_STEP
  );
  const ux = dx / horiz;
  const uz = dz / horiz;
  const startCellX = Math.floor(feet.x);
  const startCellZ = Math.floor(feet.z);
  const baseY = Math.floor(feet.y + 0.05);

  const sampleColumns: Array<{ readonly x: number; readonly z: number }> = [];
  const seenCols = new Set<string>();
  const steps = Math.max(1, Math.ceil(stepDist / 0.5));
  for (let i = 1; i <= steps; i += 1) {
    const frac = (stepDist * i) / steps;
    const cx = Math.floor(feet.x + ux * frac);
    const cz = Math.floor(feet.z + uz * frac);
    const key = `${cx},${cz}`;
    if (seenCols.has(key)) continue;
    seenCols.add(key);
    sampleColumns.push({ x: cx, z: cz });
  }
  if (sampleColumns.length === 0) return null;

  // Record diagonal corner columns so straight strides never clip pillars or hazards.
  const diagonalCorners: Array<{
    readonly stepIndex: number;
    readonly ax: number;
    readonly az: number;
    readonly bx: number;
    readonly bz: number;
  }> = [];
  let prevColX = startCellX;
  let prevColZ = startCellZ;
  for (let i = 0; i < sampleColumns.length; i += 1) {
    const col = sampleColumns[i]!;
    if (col.x !== prevColX && col.z !== prevColZ) {
      diagonalCorners.push({
        stepIndex: i,
        ax: prevColX,
        az: col.z,
        bx: col.x,
        bz: prevColZ,
      });
    }
    prevColX = col.x;
    prevColZ = col.z;
  }

  const queryPositions: Array<{ readonly x: number; readonly y: number; readonly z: number }> = [
    { x: startCellX, y: baseY + 2, z: startCellZ },
  ];
  for (const col of sampleColumns) {
    queryPositions.push(
      { x: col.x, y: baseY - 2, z: col.z },
      { x: col.x, y: baseY - 1, z: col.z },
      { x: col.x, y: baseY, z: col.z },
      { x: col.x, y: baseY + 1, z: col.z },
      { x: col.x, y: baseY + 2, z: col.z }
    );
  }
  const cornerQueryBase = queryPositions.length;
  for (const corner of diagonalCorners) {
    for (const [cx, cz] of [
      [corner.ax, corner.az],
      [corner.bx, corner.bz],
    ] as const) {
      queryPositions.push(
        { x: cx, y: baseY - 1, z: cz },
        { x: cx, y: baseY, z: cz },
        { x: cx, y: baseY + 1, z: cz },
        { x: cx, y: baseY + 2, z: cz }
      );
    }
  }
  const read = readBlocks(queryPositions);
  if (read.facts.length !== queryPositions.length) return null;

  const blockAt = (index: number): string | null => {
    const fact = read.facts[index];
    return fact !== undefined && fact.status === "observed" ? fact.block : null;
  };
  const cornerOffsetByStep = new Map<number, number>();
  for (let i = 0; i < diagonalCorners.length; i += 1) {
    cornerOffsetByStep.set(diagonalCorners[i]!.stepIndex, cornerQueryBase + i * 8);
  }
  const cornerClearAt = (stepIndex: number, minY: number, maxY: number): boolean => {
    const baseOffset = cornerOffsetByStep.get(stepIndex);
    if (baseOffset === undefined) return true;
    const minRel = Math.max(-1, minY - baseY);
    const maxRel = Math.min(2, maxY - baseY);
    for (let side = 0; side < 2; side += 1) {
      const sideOffset = baseOffset + side * 4;
      if (minRel - 1 >= -1) {
        const floorBlk = blockAt(sideOffset + minRel);
        if (floorBlk === null || DIRECT_MELEE_HAZARD_BLOCKS.has(floorBlk)) {
          return false;
        }
      }
      for (let rel = minRel; rel <= maxRel; rel += 1) {
        const blk = blockAt(sideOffset + (rel + 1));
        if (blk === null || DIRECT_MELEE_HAZARD_BLOCKS.has(blk) || !isDirectMeleePassable(blk)) {
          return false;
        }
      }
    }
    return true;
  };

  let prevAbove = blockAt(0);
  let prevHead: string | null = null;
  let currentY = baseY;
  let allowStepUp = false;
  let allowStepDown = false;
  for (let i = 0; i < sampleColumns.length; i += 1) {
    const offset = 1 + i * 5;
    const yDelta = currentY - baseY;
    const floorBelow = blockAt(offset);
    const floor = blockAt(offset + 1);
    const body = blockAt(offset + 2);
    const head = blockAt(offset + 3);
    const above = blockAt(offset + 4);
    if (
      floor === null ||
      body === null ||
      head === null ||
      DIRECT_MELEE_HAZARD_BLOCKS.has(floor) ||
      DIRECT_MELEE_HAZARD_BLOCKS.has(body) ||
      DIRECT_MELEE_HAZARD_BLOCKS.has(head)
    ) {
      return null;
    }

    let nextY: number | null = null;
    if (yDelta === 0) {
      if (isDirectMeleeSolidFloor(floor) && isDirectMeleePassable(body) && isDirectMeleePassable(head)) {
        nextY = baseY;
      } else if (
        isDirectMeleeSolidFloor(body) &&
        isDirectMeleePassable(head) &&
        above !== null &&
        !DIRECT_MELEE_HAZARD_BLOCKS.has(above) &&
        isDirectMeleePassable(above) &&
        prevAbove !== null &&
        !DIRECT_MELEE_HAZARD_BLOCKS.has(prevAbove) &&
        isDirectMeleePassable(prevAbove)
      ) {
        nextY = baseY + 1;
        allowStepUp = true;
      } else if (
        isDirectMeleePassable(floor) &&
        isDirectMeleePassable(body) &&
        isDirectMeleePassable(head) &&
        floorBelow !== null &&
        isDirectMeleeSolidFloor(floorBelow)
      ) {
        nextY = baseY - 1;
        allowStepDown = true;
      }
    } else if (yDelta === 1) {
      if (
        isDirectMeleeSolidFloor(body) &&
        isDirectMeleePassable(head) &&
        above !== null &&
        !DIRECT_MELEE_HAZARD_BLOCKS.has(above) &&
        isDirectMeleePassable(above)
      ) {
        nextY = baseY + 1;
      } else if (
        isDirectMeleeSolidFloor(floor) &&
        isDirectMeleePassable(body) &&
        isDirectMeleePassable(head) &&
        above !== null &&
        !DIRECT_MELEE_HAZARD_BLOCKS.has(above) &&
        isDirectMeleePassable(above)
      ) {
        nextY = baseY;
        allowStepDown = true;
      }
    } else {
      // yDelta === -1
      if (
        floorBelow !== null &&
        isDirectMeleeSolidFloor(floorBelow) &&
        isDirectMeleePassable(floor) &&
        isDirectMeleePassable(body)
      ) {
        nextY = baseY - 1;
      } else if (
        isDirectMeleeSolidFloor(floor) &&
        isDirectMeleePassable(body) &&
        isDirectMeleePassable(head) &&
        prevHead !== null &&
        !DIRECT_MELEE_HAZARD_BLOCKS.has(prevHead) &&
        isDirectMeleePassable(prevHead)
      ) {
        nextY = baseY;
        allowStepUp = true;
      }
    }

    if (nextY === null) return null;
    if (!cornerClearAt(i, Math.min(currentY, nextY), Math.max(currentY, nextY) + 1)) {
      return null;
    }
    currentY = nextY;
    prevAbove = above;
    prevHead = head;
  }

  return {
    waypoint: {
      x: feet.x + ux * stepDist,
      y: currentY,
      z: feet.z + uz * stepDist,
    },
    allowStepUp,
    allowStepDown,
  };
}

/** Java 1.20.1 full-charge recovery with the engagement's minimum interval. */
export function meleeSwingCooldownMsFor(itemName: string | null | undefined): number {
  switch (itemName) {
    case "wooden_axe":
    case "stone_axe":
      return 1_250;
    case "iron_axe":
      return 1_115;
    case "golden_axe":
    case "diamond_axe":
    case "netherite_axe":
    case "wooden_hoe":
    case "golden_hoe":
      return 1_000;
    case "trident":
      return 910;
  }
  if (itemName?.endsWith("_shovel")) return 1_000;
  if (itemName?.endsWith("_pickaxe")) return 835;
  if (itemName?.endsWith("_sword")) return 625;
  return MELEE_SWING_COOLDOWN_MS;
}

interface EngageProgress {
  swings: number;
  hitsConfirmed: number;
  lastAttackAt: number | null;
  lastStrikeHeld: { known: boolean; name: string | null } | null;
  shieldRaises: number;
  guardRaisedByEngagement: boolean;
}

interface EngageRun {
  readonly deps: MinecraftCapabilityDependencies;
  readonly context: MinecraftCapabilityContext;
  readonly clock: () => number;
  readonly delegationId: string;
  readonly signal: AbortSignal | undefined;
  readonly deadline: number;
  readonly maxSwings: number;
  readonly minHealth: number | undefined;
  readonly tool: { readonly item: string; readonly inventorySlot?: number } | undefined;
  readonly useOffHandShield: boolean;
  readonly before: MinecraftObservationSnapshot | null;
  readonly progress: EngageProgress;
  readonly actions: MinecraftCapabilityActionRef[];
  readonly diagnostics: string[];
  readonly capture: (entityId: number) => MinecraftObservationSnapshot;
}

interface EngageTargetPlan {
  readonly entityId: number;
  readonly expectedName: string | undefined;
  readonly targetSwings: number;
  readonly initialPosition?: MinecraftCapabilityVec3 | null;
  /** Per-target prefix so sequential delegations never collide. */
  readonly delegationPrefix?: string;
}

interface EngageAttemptOutcome {
  readonly status: MinecraftCapabilityStatus;
  readonly stopReason: string | null;
  readonly summary: string;
  readonly targetRemoved: boolean;
  readonly snapshot: MinecraftObservationSnapshot | null;
  /** True when this termination must end the whole engagement, not just one target. */
  readonly sequenceStop: boolean;
}

/** The off-hand shield stack, or null when the slot does not hold a shield. */
function readOffHandShield(
  snapshot: MinecraftObservationSnapshot
): Record<string, unknown> | null {
  const stack = jsonValue(snapshot, "inventory.slot.45", "minecraft.inventory_slot.v1");
  return isRecord(stack) && stack.name === "shield" ? stack : null;
}

function engageFinalDistance(
  snapshot: MinecraftObservationSnapshot | null,
  entityId: number | null
): number | null {
  if (snapshot === null || entityId === null) return null;
  const feet = feetOf(snapshot);
  const entity = entityById(snapshot, entityId);
  if (feet === null || entity?.position === null || entity?.position === undefined) return null;
  return Math.round(distance(feet, entity.position) * 100) / 100;
}

/**
 * Runs one caller-selected target through the bounded approach/strike loop.
 *
 * All counters are shared with the enclosing engagement so a sequence keeps a
 * single swing budget, one melee cooldown timeline and one off-hand guard.
 * The routine never chooses a target; it only executes `plan`.
 */
async function runEngageTarget(
  run: EngageRun,
  plan: EngageTargetPlan
): Promise<EngageAttemptOutcome> {
  const { deps, context, clock, progress } = run;
  const { entityId, expectedName } = plan;
  const signal = run.signal;
  const deadline = run.deadline;
  const delegationPrefix = plan.delegationPrefix ?? run.delegationId;
  const startSwings = progress.swings;
  const startHits = progress.hitsConfirmed;
  let approachAttempts = 0;
  let consecutiveDirectChases = 0;
  let consecutiveAquaticChases = 0;
  let aquaticStalls = 0;
  let strikeOutOfReachRetries = 0;
  let forceApproachAfterMiss = false;
  let lastPosition: MinecraftCapabilityVec3 | null = plan.initialPosition ?? null;
  let lastTargetUuid: string | null = null;
  let occlusionPolls = 0;
  let graceEnds = 0;

  type AquaticChaseOutcome =
    | { readonly kind: "attempted" }
    | { readonly kind: "cancelled" }
    | {
        readonly kind: "skipped";
        readonly reason?: "lava_ahead" | "wall_blocked" | "look_failed" | "press_failed";
        readonly detail?: string;
        readonly headSubmerged?: boolean;
      };

  async function tryAquaticMeleeChase(
    snapshot: MinecraftObservationSnapshot,
    feet: MinecraftCapabilityVec3,
    targetPos: MinecraftCapabilityVec3,
    budgetMs: number
  ): Promise<AquaticChaseOutcome> {
    if (
      run.useOffHandShield ||
      deps.body.actions.blocking === true ||
      budgetMs < 150
    ) {
      return { kind: "skipped" };
    }
    const sliceDeadline = Math.min(deadline, clock() + budgetMs);
    const dx = targetPos.x - feet.x;
    const dy = targetPos.y - feet.y;
    const dz = targetPos.z - feet.z;
    const horiz = Math.hypot(dx, dz);
    const feetCell = {
      x: Math.floor(feet.x),
      y: Math.floor(feet.y + 0.15),
      z: Math.floor(feet.z),
    };
    const probePositions: Array<{ readonly x: number; readonly y: number; readonly z: number }> = [
      { x: feetCell.x, y: feetCell.y - 1, z: feetCell.z },
      { x: feetCell.x, y: feetCell.y + 1, z: feetCell.z },
      { x: feetCell.x, y: feetCell.y + 2, z: feetCell.z },
    ];
    let hasAheadProbe = false;
    if (horiz >= 0.25) {
      const ux = dx / horiz;
      const uz = dz / horiz;
      let aheadX = Math.floor(feet.x + ux * 0.85);
      let aheadZ = Math.floor(feet.z + uz * 0.85);
      if (aheadX === feetCell.x && aheadZ === feetCell.z) {
        const chebyshevStep = 1 / Math.max(Math.abs(ux), Math.abs(uz));
        aheadX = Math.floor(feet.x + ux * chebyshevStep);
        aheadZ = Math.floor(feet.z + uz * chebyshevStep);
      }
      if (aheadX !== feetCell.x || aheadZ !== feetCell.z) {
        hasAheadProbe = true;
        probePositions.push(
          { x: aheadX, y: feetCell.y - 1, z: aheadZ },
          { x: aheadX, y: feetCell.y, z: aheadZ },
          { x: aheadX, y: feetCell.y + 1, z: aheadZ },
          { x: aheadX, y: feetCell.y + 2, z: aheadZ }
        );
      }
    }
    const facts = deps.body.readBlocks(probePositions).facts;
    const belowFeetFact = facts[0];
    const headFact = facts[1];
    const aboveHeadFact = facts[2];
    const aheadBelowFact = hasAheadProbe ? facts[3] : undefined;
    const aheadFeetFact = hasAheadProbe ? facts[4] : undefined;
    const aheadHeadFact = hasAheadProbe ? facts[5] : undefined;
    const aheadAboveFact = hasAheadProbe ? facts[6] : undefined;

    for (const candidate of [aheadBelowFact, aheadFeetFact, aheadHeadFact]) {
      if (isAquaticHazardBlock(candidate)) {
        return {
          kind: "skipped",
          reason: "lava_ahead",
          detail: `${candidate.block} at (${candidate.position.x},${candidate.position.y},${candidate.position.z})`,
        };
      }
    }

    const headSubmerged = headFact !== undefined && isWaterBlock(headFact);
    const ceilingBlocked = headSubmerged && isSolidAquaticBlock(aboveHeadFact);
    const aheadFeetSolid = isSolidAquaticBlock(aheadFeetFact);
    const aheadHeadSolid = isSolidAquaticBlock(aheadHeadFact);
    const climbableStepAhead =
      aheadFeetSolid &&
      aheadHeadFact !== undefined &&
      (isPassableBlock(aheadHeadFact) || isWaterBlock(aheadHeadFact)) &&
      aheadAboveFact !== undefined &&
      (isPassableBlock(aheadAboveFact) || isWaterBlock(aheadAboveFact));
    if (aheadFeetSolid && aheadHeadSolid && (dy <= 0.8 || !headSubmerged)) {
      return {
        kind: "skipped",
        reason: "wall_blocked",
        detail: `${aheadFeetFact.block} at (${aheadFeetFact.position.x},${aheadFeetFact.position.y},${aheadFeetFact.position.z})`,
        headSubmerged,
      };
    }

    const wantRise =
      !ceilingBlocked &&
      (dy > 0.35 || (!headSubmerged && dy >= -0.15) || climbableStepAhead);
    const wantDive = !wantRise && dy < -0.35;
    if (wantDive && isAquaticHazardBlock(belowFeetFact)) {
      return {
        kind: "skipped",
        reason: "lava_ahead",
        detail: `${belowFeetFact.block} at (${belowFeetFact.position.x},${belowFeetFact.position.y},${belowFeetFact.position.z})`,
      };
    }
    const yaw =
      horiz < 0.15
        ? (numberValue(snapshot, "self.yaw") ?? yawToward(feet, targetPos))
        : yawToward(feet, targetPos);
    const rawPitch = Math.atan2(dy, Math.max(0.25, horiz));
    const pitch = wantDive
      ? Math.max(-1.35, Math.min(-0.35, rawPitch))
      : Math.max(-0.5, Math.min(0.6, rawPitch));

    const isAborted = (): boolean => signal?.aborted === true;
    if (wantDive && deps.body.actions.floating === true && deps.body.actions.floatGuard !== undefined) {
      const released = await deps.body.actions.floatGuard({ state: "release" });
      run.actions.push(actionRef(released));
      if (released.status === "cancelled" || isAborted()) {
        return { kind: "cancelled" };
      }
      if (released.status !== "completed") {
        return { kind: "skipped", reason: "press_failed", detail: released.summary };
      }
      run.diagnostics.push("released active floatGuard to dive toward target");
    }

    const currentYaw = numberValue(snapshot, "self.yaw");
    const currentPitch = numberValue(snapshot, "self.pitch");
    const needsLook =
      currentYaw === null ||
      currentPitch === null ||
      Math.abs(normalizeYaw(yaw - currentYaw)) > 0.18 ||
      Math.abs(currentPitch - pitch) > 0.25;
    if (needsLook) {
      const look = await deps.body.actions.look({
        yaw,
        pitch,
        timeoutMs: Math.max(1, Math.min(800, Math.floor(sliceDeadline - clock()))),
        ...(signal === undefined ? {} : { signal }),
      });
      run.actions.push(actionRef(look));
      if (look.status === "cancelled" || isAborted()) {
        return { kind: "cancelled" };
      }
      if (look.status !== "completed") {
        return { kind: "skipped", reason: "look_failed", detail: look.summary };
      }
    }

    if (dispatchBlocker(context, signal, deadline, true) !== null) {
      return { kind: isAborted() ? "cancelled" : "skipped" };
    }
    const remaining = Math.floor(sliceDeadline - clock());
    if (remaining < 150) {
      return { kind: "skipped" };
    }
    const gapToStrike = Math.max(0, Math.hypot(dx, dy, dz) - (MELEE_ENGAGE_REACH - 0.6));
    const adaptivePulseMs =
      gapToStrike <= 1.2
        ? AQUATIC_MELEE_CLOSE_PULSE_MS
        : gapToStrike <= 2.5
          ? AQUATIC_MELEE_MEDIUM_PULSE_MS
          : AQUATIC_MELEE_PULSE_MS;
    const pulseMs = Math.min(adaptivePulseMs, remaining);
    const keys =
      horiz < 0.35 && wantRise
        ? { jump: true }
        : {
            forward: true,
            ...(wantRise ? { jump: true } : {}),
            // Minecraft 1.13+ requires sprint to dive downward from the water surface.
            ...(wantDive || (headSubmerged && !wantRise) ? { sprint: true } : {}),
          };
    const press = await deps.body.actions.pressKeys({
      keys,
      durationMs: pulseMs,
      ...(signal === undefined ? {} : { signal }),
    });
    run.actions.push(actionRef(press));
    if (press.status === "cancelled" || isAborted()) {
      return { kind: "cancelled" };
    }
    if (press.status !== "completed" && press.status !== "partial") {
      return { kind: "skipped", reason: "press_failed", detail: press.summary };
    }
    return { kind: "attempted" };
  }

  async function tryDirectMeleeChase(
    feet: MinecraftCapabilityVec3,
    targetPos: MinecraftCapabilityVec3,
    budgetMs: number
  ): Promise<{ readonly attempted: boolean; readonly cancelled: boolean }> {
    const walkWaypoints = deps.body.actions.walkWaypoints;
    if (
      walkWaypoints === undefined ||
      run.useOffHandShield ||
      deps.body.actions.blocking === true ||
      budgetMs < 100
    ) {
      return { attempted: false, cancelled: false };
    }
    const waypointPlan = planDirectMeleeWaypoint(
      (positions) => deps.body.readBlocks(positions),
      feet,
      targetPos
    );
    if (waypointPlan === null) {
      return { attempted: false, cancelled: false };
    }
    const walk = await walkWaypoints({
      waypoints: [waypointPlan.waypoint],
      allowStepUp: waypointPlan.allowStepUp,
      allowStepDown: waypointPlan.allowStepDown,
      maxDurationMs: Math.max(100, Math.min(5_000, Math.floor(budgetMs))),
      ...(signal === undefined ? {} : { signal }),
    });
    run.actions.push(actionRef(walk));
    return {
      attempted: true,
      cancelled: walk.status === "cancelled" || signal?.aborted === true,
    };
  }

  const capture = () => run.capture(entityId);
  const targetSwings = () => progress.swings - startSwings;
  const targetHits = () => progress.hitsConfirmed - startHits;

  const done = (
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    targetRemoved: boolean,
    snapshot: MinecraftObservationSnapshot | null,
    sequenceStop = false
  ): EngageAttemptOutcome => ({ status, stopReason, summary, targetRemoved, snapshot, sequenceStop });

  // Progress is judged per target so a later target never inherits an earlier
  // target's confirmed hits; the shared totals still cap the whole sequence.
  const unfinishedStatus = (targetObserved: boolean): MinecraftCapabilityStatus =>
    targetHits() > 0
      ? "partial"
      : targetSwings() > 0
        ? targetObserved
          ? "partial"
          : "unknown"
        : "blocked";

  const finishTargetNotObserved = (
    snapshot: MinecraftObservationSnapshot,
    causeDetail: string,
    removalObserved = false
  ): EngageAttemptOutcome => {
    if (removalObserved) {
      const cleanup = deps.spatial?.markTrackedMobGone?.(
        snapshot.dimension,
        {
          ...(lastTargetUuid === null ? {} : { uuid: lastTargetUuid }),
          entityId: String(entityId),
        },
        snapshot.capturedAt
      );
      if (cleanup !== undefined) void cleanup.catch(() => {});
      return done(
        "completed",
        null,
        `entity ${entityId} was no longer tracked after ${targetHits()} confirmed hit(s)`,
        true,
        snapshot
      );
    }
    if (targetHits() > 0) {
      return done(
        "partial",
        "target_no_longer_observed",
        `entity ${entityId} is no longer observed after ${targetHits()} confirmed hit(s) (${causeDetail}); cause unattributed`,
        false,
        snapshot
      );
    }
    if (targetSwings() > 0) {
      return done(
        "unknown",
        "target_no_longer_observed",
        `entity ${entityId} is no longer observed after ${targetSwings()} unverified swing(s) (${causeDetail}); cause unattributed`,
        false,
        snapshot
      );
    }
    return done(
      "blocked",
      "target_lost",
      `entity ${entityId} is no longer observed before any swing (${causeDetail})`,
      false,
      snapshot
    );
  };

  function nextTravelStep(
    kind: "approach" | "reposition",
    position: MinecraftCapabilityVec3,
    selfFeet?: MinecraftCapabilityVec3 | null
  ): MinecraftTravelRequest {
    approachAttempts += 1;
    let targetPos: MinecraftBlockPosition = {
      x: Math.floor(position.x),
      y: Math.floor(position.y),
      z: Math.floor(position.z),
    };
    let arrival: MinecraftTravelRequest["arrival"] =
      kind === "reposition"
        ? { kind: "near", radius: 1.5, metric: "3d" }
        : { kind: "near", radius: ENGAGE_APPROACH_RADIUS, metric: "horizontal" };
    if (kind === "reposition") {
      const column = [1, 2, 3, 4].map((drop) => ({
        x: targetPos.x,
        y: targetPos.y - drop,
        z: targetPos.z,
      }));
      const facts = deps.body.readBlocks(column).facts;
      const directBelow = facts[0];
      if (directBelow !== undefined && directBelow.status === "observed" && isPassableBlock(directBelow)) {
        // Airborne target: project onto observed standable floor directly below,
        // or fall back to horizontal arrival at player floor level when hovering
        // over a gap within vertical melee reach.
        let projectedY: number | null = null;
        for (let idx = 1; idx < facts.length; idx += 1) {
          const cell = facts[idx];
          if (cell === undefined || cell.status !== "observed") break;
          if (!isPassableBlock(cell) && !isLavaBlock(cell) && !isWaterBlock(cell)) {
            projectedY = targetPos.y - idx;
            break;
          }
          if (isLavaBlock(cell)) break;
        }
        if (projectedY !== null) {
          targetPos = { x: targetPos.x, y: projectedY, z: targetPos.z };
        } else if (
          selfFeet != null &&
          position.y > selfFeet.y &&
          position.y - selfFeet.y <= 2.5
        ) {
          targetPos = { x: targetPos.x, y: Math.floor(selfFeet.y), z: targetPos.z };
          arrival = { kind: "near", radius: 1.5, metric: "horizontal" };
        }
      }
    }
    const shielded = run.useOffHandShield || deps.body.actions.blocking === true;
    return {
      delegationId: `${delegationPrefix}:${kind}-${approachAttempts}`,
      target: {
        kind: "cell",
        position: targetPos,
      },
      arrival,
      allowedModes: ["walk", "step", "drop", "jump"],
      targetSource: { kind: "agent", ref: delegationPrefix, revision: "1" },
      budget: {
        // A raised off-hand shield slows travel (both approach and reposition);
        // give that bounded step more wall time without changing the caller's
        // overall engagement deadline.
        maxWallTimeMs: Math.min(
          shielded
            ? SHIELDED_ENGAGE_APPROACH_MAX_WALL_TIME_MS
            : kind === "reposition"
              ? ENGAGE_REPOSITION_MAX_WALL_TIME_MS
              : ENGAGE_APPROACH_MAX_WALL_TIME_MS,
          Math.max(500, deadline - clock())
        ),
        maxSearchNodes: 1_200,
        maxSearchEdges: 6_400,
      },
      ...(signal === undefined ? {} : { signal }),
    };
  }

  async function raiseOffHandGuard(
    snapshot: MinecraftObservationSnapshot,
    targetPos: MinecraftCapabilityVec3,
    skipLook = false
  ): Promise<void> {
    const { actions: bodyActions } = deps.body;
    if (!run.useOffHandShield || bodyActions.shieldGuard === undefined || bodyActions.blocking === true ||
      dispatchBlocker(context, signal, deadline, run.actions.length > 0) !== null) return;
    const signalField = signal === undefined ? {} : { signal };
    const feet = feetOf(snapshot);
    if (!skipLook && feet !== null) {
      const yaw = yawToward(feet, targetPos);
      const currentYaw = numberValue(snapshot, "self.yaw");
      if (currentYaw === null || Math.abs(normalizeYaw(yaw - currentYaw)) > SHIELD_GUARD_AIM_TOLERANCE_RAD) {
        const look = await bodyActions.look({
          yaw,
          pitch: Math.atan2(targetPos.y - feet.y, Math.hypot(targetPos.x - feet.x, targetPos.z - feet.z)),
          timeoutMs: Math.max(1, Math.min(1_000, Math.floor(deadline - clock()))),
          ...signalField,
        });
        run.actions.push(actionRef(look));
        if (look.status !== "completed" || dispatchBlocker(context, signal, deadline, true) !== null) return;
      }
    }
    const guard = await bodyActions.shieldGuard({
      state: "raise",
      hand: "off-hand",
      // Restrict the primitive's equipment fallback to the equipped slot.
      inventorySlot: 45,
      maxDurationMs: Math.min(120_000, Math.max(1_000, Math.ceil(deadline - clock()) + 1_000)),
      ...signalField,
    });
    run.actions.push(actionRef(guard));
    if (guard.status === "completed") progress.shieldRaises += 1;
    if (guard.status === "completed" || deps.body.actions.blocking === true) {
      progress.guardRaisedByEngagement = true;
    }
  }

  async function reacquire(
    snapshot: MinecraftObservationSnapshot,
    cause: string
  ): Promise<EngageAttemptOutcome | null> {
    const stopIfInterruptedOrRemoved = (): EngageAttemptOutcome | null => {
      const blocker = dispatchBlocker(context, signal, deadline, run.actions.length > 0);
      if (blocker !== null) {
        return done(
          blocker.status,
          blocker.stopReason,
          "engagement interrupted during target reacquisition",
          false,
          snapshot,
          true
        );
      }
      const health = healthOf(snapshot);
      if (run.minHealth !== undefined && health !== null && health <= run.minHealth) {
        return done(
          unfinishedStatus(entityById(snapshot, entityId)?.position != null),
          "min_health_reached",
          `stopped at health ${health} during target reacquisition`,
          false,
          snapshot,
          true
        );
      }
      if (targetHits() > 0 && snapshot.checkedEntityTracked === false) {
        return finishTargetNotObserved(snapshot, cause, true);
      }
      return null;
    };
    const interrupted = stopIfInterruptedOrRemoved();
    if (interrupted !== null) return interrupted;
    const occludedTarget = cause === "occluded" ? entityById(snapshot, entityId) : null;
    if (
      occludedTarget?.position != null && deps.navigation !== undefined &&
      approachAttempts < MAX_ENGAGE_APPROACH_ATTEMPTS && clock() < deadline
    ) {
      if (expectedName !== undefined && !entityMatchesName(occludedTarget, expectedName)) {
        return done(
          unfinishedStatus(true),
          "target_mismatch",
          `entity ${entityId} changed identity`,
          false,
          snapshot
        );
      }
      lastPosition = occludedTarget.position;
      const beforeFeet = feetOf(snapshot);
      const beforeDist =
        beforeFeet === null ? Number.POSITIVE_INFINITY : distance(beforeFeet, lastPosition);
      if (run.useOffHandShield) {
        await raiseOffHandGuard(snapshot, lastPosition);
        const afterGuard = stopIfInterruptedOrRemoved();
        if (afterGuard !== null) return afterGuard;
      }
      const travel = await deps.navigation.travelTo(nextTravelStep("reposition", lastPosition, beforeFeet));
      snapshot = capture();
      if (travel.status === "CANCELLED") {
        return done(
          "cancelled",
          travel.stopReason ?? "aborted",
          "engagement cancelled while repositioning",
          false,
          snapshot,
          true
        );
      }
      const afterTravel = stopIfInterruptedOrRemoved();
      if (afterTravel !== null) return afterTravel;
      const found = entityById(snapshot, entityId);
      const afterFeet = feetOf(snapshot);
      const afterDist =
        afterFeet === null || found?.position == null
          ? Number.POSITIVE_INFINITY
          : distance(afterFeet, found.position);
      const movedMeters =
        beforeFeet !== null && afterFeet !== null ? distance(beforeFeet, afterFeet) : 0;
      const progressed = travel.status === "ARRIVED" || travel.status === "PARTIAL";
      const timeoutProgressed =
        travel.status === "TIMEOUT" &&
        (afterDist < beforeDist - APPROACH_MIN_PROGRESS_METERS ||
          movedMeters >= APPROACH_MIN_PROGRESS_METERS) &&
        approachAttempts < MAX_ENGAGE_APPROACH_ATTEMPTS &&
        clock() < deadline;
      if (timeoutProgressed) {
        const shieldedReposition = run.useOffHandShield || deps.body.actions.blocking === true;
        run.diagnostics.push(
          `${shieldedReposition ? "shielded reposition" : "reposition"} step ${approachAttempts} timed out after moving ` +
          `${movedMeters.toFixed(1)}m (${beforeDist.toFixed(1)}m->${afterDist.toFixed(1)}m); continuing`
        );
      } else if (!progressed) {
        run.diagnostics.push(`reposition failed: ${travel.stopReason ?? travel.status}`);
      }
      if (found?.position != null) {
        if (progressed || timeoutProgressed) {
          lastPosition = found.position;
          return null;
        }
        return done(
          unfinishedStatus(true),
          "occluded",
          `could not reposition for a clear strike on entity ${entityId}: ${rewriteNavEditAuthorizationHint(travel.summary, "entity.engage", { stripBudgetCapHint: true })}`,
          false,
          snapshot
        );
      }
    }
    if (occlusionPolls === 0) graceEnds = Math.min(deadline, clock() + 1_200);
    while (occlusionPolls < 3 && clock() < graceEnds) {
      const feet = feetOf(snapshot);
      if (occlusionPolls === 0 && feet !== null) {
        const aim = lastPosition ?? feet;
        const look = await deps.body.actions.look({
          yaw: yawToward(feet, aim),
          pitch: Math.atan2(aim.y - feet.y, Math.hypot(aim.x - feet.x, aim.z - feet.z)),
          timeoutMs: Math.max(1, Math.floor(graceEnds - clock())),
          ...(signal === undefined ? {} : { signal }),
        });
        run.actions.push(actionRef(look));
        if (look.status !== "completed") {
          const mapped = mapActionReceiptStatus(look);
          return done(mapped.status, mapped.stopReason, look.summary, false, snapshot, true);
        }
      }
      occlusionPolls += 1;
      if (run.useOffHandShield && lastPosition !== null) {
        await raiseOffHandGuard(snapshot, lastPosition, occlusionPolls === 1);
      }
      if (!await sleep(Math.min(400, Math.max(0, graceEnds - clock())), signal)) {
        return done(
          "cancelled",
          "aborted",
          "engagement cancelled during target reacquisition",
          false,
          snapshot,
          true
        );
      }
      snapshot = capture();
      const afterWait = stopIfInterruptedOrRemoved();
      if (afterWait !== null) return afterWait;
      const found = entityById(snapshot, entityId);
      if (found?.position != null) {
        if (expectedName !== undefined && !entityMatchesName(found, expectedName)) {
          return done(
            unfinishedStatus(true),
            "target_mismatch",
            `entity ${entityId} changed identity`,
            false,
            snapshot
          );
        }
        lastPosition = found.position;
        return null;
      }
    }
    if (cause === "occluded" && entityById(snapshot, entityId)?.position != null) {
      return done(
        unfinishedStatus(true),
        "occluded",
        `entity ${entityId} remains observed with its melee line of sight blocked`,
        false,
        snapshot
      );
    }
    return finishTargetNotObserved(snapshot, cause);
  }

  while (
    progress.swings < run.maxSwings &&
    clock() < deadline &&
    targetSwings() < plan.targetSwings
  ) {
    const blocker = dispatchBlocker(context, signal, deadline, run.actions.length > 0);
    if (blocker !== null) {
      const snap = capture();
      return done(
        blocker.status,
        blocker.stopReason,
        `engageEntity stopped (${blocker.stopReason}) after ${targetHits()} confirmed hit(s)`,
        false,
        snap,
        true
      );
    }

    const current = capture();
    const currentHealth = healthOf(current);
    if (run.minHealth !== undefined && currentHealth !== null && currentHealth <= run.minHealth) {
      return done(
        unfinishedStatus(entityById(current, entityId)?.position != null),
        "min_health_reached",
        `stopped at health ${currentHealth} (<= minHealth ${run.minHealth}) after ${targetHits()} hit(s)`,
        false,
        current,
        true
      );
    }

    const target = entityById(current, entityId);
    if (target === null || target.position === null) {
      const stopped = await reacquire(current, "absent from observation snapshot");
      if (stopped !== null) return stopped;
      continue;
    }
    if (target.uuid !== undefined) lastTargetUuid = target.uuid;
    if (expectedName !== undefined && !entityMatchesName(target, expectedName)) {
      return done(
        unfinishedStatus(true),
        "target_mismatch",
        `entity ${entityId} changed identity to ${target.name ?? "unknown"}`,
        false,
        current
      );
    }
    if (isNonAttackableEntity(target)) {
      return done(
        "rejected",
        "non_attackable_entity",
        `entity ${entityId} (${target.name ?? target.type ?? "unknown"}) cannot be attacked in Minecraft 1.20.1`,
        false,
        current
      );
    }

    const feet = feetOf(current);
    if (feet === null) {
      return done(
        unfinishedStatus(false),
        "position_unreadable",
        "cannot measure distance to target because player position is unreadable",
        false,
        current,
        true
      );
    }
    lastPosition = target.position;
    const dist = distance(feet, target.position);
    const inWater = isPlayerInWater(
      (positions) => deps.body.readBlocks(positions),
      current,
      feet
    );
    const eyeSubmerged = inWater
      ? (() => {
          const eyeFact = deps.body.readBlocks([
            { x: Math.floor(feet.x), y: Math.floor(feet.y + MELEE_PLAYER_EYE_HEIGHT), z: Math.floor(feet.z) },
          ]).facts[0];
          return eyeFact !== undefined && isWaterBlock(eyeFact);
        })()
      : false;
    const reach = evaluateMeleeReach(feet, { position: target.position, height: target.height, width: target.width }, inWater, eyeSubmerged);
    if (!reach.inRange || forceApproachAfterMiss) {
      const forcedClose = forceApproachAfterMiss;
      forceApproachAfterMiss = false;
      const dy = target.position.y - feet.y;
      const horizontal = Math.hypot(target.position.x - feet.x, target.position.z - feet.z);
      const canAquaticChase =
        inWater && !run.useOffHandShield && deps.body.actions.blocking !== true;
      if (!forcedClose && !canAquaticChase && horizontal <= ENGAGE_APPROACH_RADIUS && Math.abs(dy) > ENGAGE_APPROACH_RADIUS) {
        const eyeNote =
          target.height !== undefined && target.height > 0
            ? `, eye=${reach.reachDist.toFixed(1)}m`
            : "";
        return done(
          unfinishedStatus(true),
          "out_of_reach",
          `Target ${entityId} is ${dy > 0 ? "above" : "below"} melee reach ` +
          `(dy=${dy.toFixed(1)}m, horiz=${horizontal.toFixed(1)}m, 3d=${dist.toFixed(1)}m${eyeNote} > ${MELEE_ENGAGE_REACH}m)`,
          false,
          current
        );
      }
      if (!inWater) {
        consecutiveAquaticChases = 0;
        aquaticStalls = 0;
      }
      if (canAquaticChase) {
        const oxygen = oxygenOf(current);
        if (oxygen !== null && oxygen <= AQUATIC_CHASE_MIN_OXYGEN) {
          return done(
            unfinishedStatus(true),
            "low_oxygen",
            `stopped aquatic chase at low oxygen (${oxygen}/20) after ${targetHits()} hit(s)`,
            false,
            current,
            true
          );
        }
        if (dist > AQUATIC_MELEE_CHASE_MAX_DIST) {
          return done(
            unfinishedStatus(true),
            "out_of_reach",
            `entity ${entityId} is ${dist.toFixed(1)}m away in water (> ${AQUATIC_MELEE_CHASE_MAX_DIST}m aquatic chase range)`,
            false,
            current
          );
        }
        if (consecutiveAquaticChases >= MAX_CONSECUTIVE_AQUATIC_CHASES) {
          return done(
            unfinishedStatus(true),
            "out_of_reach",
            `entity ${entityId} remained ${dist.toFixed(1)}m away after ${consecutiveAquaticChases} aquatic chase pulse(s)`,
            false,
            current
          );
        }
        const aquatic = await tryAquaticMeleeChase(
          current,
          feet,
          target.position,
          Math.min(AQUATIC_MELEE_PULSE_MS + 200, Math.max(0, deadline - clock()))
        );
        if (aquatic.kind === "cancelled") {
          return done(
            "cancelled",
            "aborted",
            "engageEntity was cancelled while swimming toward target",
            false,
            capture(),
            true
          );
        }
        if (aquatic.kind === "attempted") {
          consecutiveAquaticChases += 1;
          const postSwim = capture();
          const postSwimHealth = healthOf(postSwim);
          if (run.minHealth !== undefined && postSwimHealth !== null && postSwimHealth <= run.minHealth) {
            return done(
              unfinishedStatus(entityById(postSwim, entityId)?.position != null),
              "min_health_reached",
              `stopped at health ${postSwimHealth} (<= minHealth ${run.minHealth}) after ${targetHits()} hit(s)`,
              false,
              postSwim,
              true
            );
          }
          const postSwimOxygen = oxygenOf(postSwim);
          if (postSwimOxygen !== null && postSwimOxygen <= AQUATIC_CHASE_MIN_OXYGEN) {
            return done(
              unfinishedStatus(entityById(postSwim, entityId)?.position != null),
              "low_oxygen",
              `stopped aquatic chase at low oxygen (${postSwimOxygen}/20) after ${targetHits()} hit(s)`,
              false,
              postSwim,
              true
            );
          }
          const postSwimTarget = entityById(postSwim, entityId);
          const postSwimFeet = feetOf(postSwim);
          if (postSwimTarget?.position == null) {
            const stopped = await reacquire(postSwim, "absent after swimming");
            if (stopped !== null) return stopped;
            continue;
          }
          lastPosition = postSwimTarget.position;
          if (dispatchBlocker(context, signal, deadline, run.actions.length > 0) !== null) {
            continue;
          }
          const postSwimDist =
            postSwimFeet === null
              ? Number.POSITIVE_INFINITY
              : distance(postSwimFeet, postSwimTarget.position);
          const playerMoved = postSwimFeet === null ? 0 : distance(feet, postSwimFeet);
          if (postSwimDist <= MELEE_ENGAGE_REACH || postSwimDist < dist - 0.2 || playerMoved >= 0.15) {
            aquaticStalls = 0;
            continue;
          }
          aquaticStalls += 1;
          if (aquaticStalls >= AQUATIC_CHASE_MAX_STALLS) {
            return done(
              unfinishedStatus(true),
              "out_of_reach",
              `aquatic chase stalled after ${consecutiveAquaticChases} pulse(s) (${postSwimDist.toFixed(1)}m away)`,
              false,
              postSwim
            );
          }
          continue;
        }
        if (aquatic.reason === "lava_ahead") {
          return done(
            unfinishedStatus(true),
            "lava_ahead",
            `stopped aquatic chase before hazard (${aquatic.detail})`,
            false,
            current
          );
        }
        if (aquatic.reason === "look_failed" || aquatic.reason === "press_failed") {
          return done(
            unfinishedStatus(true),
            aquatic.reason,
            `aquatic chase failed: ${aquatic.detail ?? aquatic.reason}`,
            false,
            capture()
          );
        }
        if (
          aquatic.reason === "wall_blocked" &&
          !(
            aquatic.headSubmerged !== true &&
            deps.navigation !== undefined &&
            booleanValue(current, "self.on_ground") === true
          )
        ) {
          return done(
            unfinishedStatus(true),
            "out_of_reach",
            `aquatic chase blocked by ${aquatic.detail} while entity ${entityId} is ${dist.toFixed(1)}m away`,
            false,
            current
          );
        }
        if (aquatic.reason === undefined) {
          // Remaining budget below a single pulse; let main loop's deadline check finalize.
          if (dispatchBlocker(context, signal, deadline, run.actions.length > 0) !== null) {
            continue;
          }
          return done(
            unfinishedStatus(true),
            "timeout",
            `insufficient remaining budget to continue aquatic chase (${dist.toFixed(1)}m away)`,
            false,
            capture(),
            true
          );
        }
      }
      let approachTargetPos = target.position;
      if (consecutiveDirectChases < MAX_CONSECUTIVE_DIRECT_CHASES) {
        const direct = await tryDirectMeleeChase(
          feet,
          target.position,
          Math.min(600, Math.max(0, deadline - clock()))
        );
        if (direct.cancelled) {
          return done(
            "cancelled",
            "aborted",
            "engageEntity was cancelled while closing distance",
            false,
            capture(),
            true
          );
        }
        if (direct.attempted) {
          consecutiveDirectChases += 1;
          const postDirect = capture();
          const postDirectHealth = healthOf(postDirect);
          if (run.minHealth !== undefined && postDirectHealth !== null && postDirectHealth <= run.minHealth) {
            return done(
              unfinishedStatus(entityById(postDirect, entityId)?.position != null),
              "min_health_reached",
              `stopped at health ${postDirectHealth} (<= minHealth ${run.minHealth}) after ${targetHits()} hit(s)`,
              false,
              postDirect,
              true
            );
          }
          const postDirectTarget = entityById(postDirect, entityId);
          const postDirectFeet = feetOf(postDirect);
          if (postDirectTarget?.position == null) {
            const stopped = await reacquire(postDirect, "absent after approaching");
            if (stopped !== null) return stopped;
            continue;
          }
          lastPosition = postDirectTarget.position;
          approachTargetPos = postDirectTarget.position;
          if (dispatchBlocker(context, signal, deadline, run.actions.length > 0) !== null) {
            continue;
          }
          const postDirectDist =
            postDirectFeet === null
              ? Number.POSITIVE_INFINITY
              : distance(postDirectFeet, postDirectTarget.position);
          const postDirectInRange =
            postDirectFeet !== null &&
            evaluateMeleeReach(
              postDirectFeet,
              { position: postDirectTarget.position, height: postDirectTarget.height, width: postDirectTarget.width },
              false,
              false
            ).inRange;
          if ((!forcedClose && postDirectInRange) || postDirectDist < dist - 0.3) {
            continue;
          }
        }
      }
      if (deps.navigation === undefined) {
        return done(
          unfinishedStatus(true),
          "out_of_reach",
          `entity ${entityId} is ${dist.toFixed(1)}m away (> ${MELEE_ENGAGE_REACH}m melee reach) and navigation is unavailable`,
          false,
          current
        );
      }
      if (approachAttempts >= MAX_ENGAGE_APPROACH_ATTEMPTS) {
        return done(
          unfinishedStatus(true),
          "out_of_reach",
          `entity ${entityId} remained ${dist.toFixed(1)}m away after ${approachAttempts} approach step(s)`,
          false,
          current
        );
      }
      if (run.useOffHandShield) {
        await raiseOffHandGuard(current, approachTargetPos);
        if (dispatchBlocker(context, signal, deadline, run.actions.length > 0) !== null) continue;
      }
      const stepKind = forcedClose && reach.inRange ? "reposition" : "approach";
      const navResult = await deps.navigation.travelTo(nextTravelStep(stepKind, approachTargetPos, feet));
      if (navResult.status === "CANCELLED") {
        const afterCancel = capture();
        return done(
          "cancelled",
          navResult.stopReason ?? "aborted",
          "engageEntity was cancelled while closing distance",
          false,
          afterCancel,
          true
        );
      }
      const postNav = capture();
      const postTarget = entityById(postNav, entityId);
      const postFeet = feetOf(postNav);
      if (postTarget === null || postTarget.position === null) {
        const stopped = await reacquire(postNav, "absent after approaching");
        if (stopped !== null) return stopped;
        continue;
      }
      const postDist = postFeet === null ? Number.POSITIVE_INFINITY : distance(postFeet, postTarget.position);
      const postInRange =
        postFeet !== null &&
        evaluateMeleeReach(
          postFeet,
          { position: postTarget.position, height: postTarget.height, width: postTarget.width },
          false,
          false
        ).inRange;
      if (
        (!postInRange || forcedClose) &&
        navResult.status !== "ARRIVED" &&
        navResult.status !== "PARTIAL"
      ) {
        // When a bounded approach slice times out after closing meaningful
        // distance, re-sample the target's live position and continue within
        // the caller's overall engagement deadline.
        const shieldedApproach = run.useOffHandShield || deps.body.actions.blocking === true;
        const stepProgressed = postDist < dist - APPROACH_MIN_PROGRESS_METERS;
        if (
          navResult.status === "TIMEOUT" &&
          stepProgressed &&
          approachAttempts < MAX_ENGAGE_APPROACH_ATTEMPTS &&
          clock() < deadline
        ) {
          run.diagnostics.push(
            `${shieldedApproach ? "shielded approach" : "approach"} step ${approachAttempts} timed out after closing ` +
            `${dist.toFixed(1)}m->${postDist.toFixed(1)}m; continuing`
          );
        } else {
          const mappedNavStatus = mapNavigationStatus(navResult.status);
          run.diagnostics.push(`approach failed: ${navResult.stopReason ?? navResult.status}`);
          return done(
            targetHits() > 0 ? "partial" : targetSwings() > 0 ? "unknown" : mappedNavStatus,
            navResult.stopReason ?? "navigation_blocked",
            `could not close to melee range (${postDist.toFixed(1)}m away): ${rewriteNavEditAuthorizationHint(navResult.summary, "entity.engage", { stripBudgetCapHint: true })}`,
            false,
            postNav
          );
        }
      }
      // Recheck health, scope and target identity on the next observation before swinging.
      consecutiveDirectChases = 0;
      consecutiveAquaticChases = 0;
      aquaticStalls = 0;
      lastPosition = postTarget.position;
      continue;
    }

    // The previous target's strike may still be recovering. Wait it out here so
    // the shared cooldown timeline is respected across target transitions.
    if (targetSwings() === 0 && progress.lastAttackAt !== null) {
      const initialHeld = run.before === null ? null : heldItemOf(run.before).item?.name ?? null;
      const activeItemName = heldItemOf(current).item?.name ?? run.tool?.item ?? initialHeld;
      const remainingCooldownMs = Math.max(
        0,
        meleeSwingCooldownMsFor(activeItemName) - Math.max(0, clock() - progress.lastAttackAt)
      );
      const waitMs = Math.min(remainingCooldownMs, Math.max(0, deadline - clock()));
      if (waitMs > 0) {
        const guardStartedAt = clock();
        if (run.useOffHandShield && waitMs >= MIN_SHIELD_RECOVERY_GUARD_MS) {
          await raiseOffHandGuard(current, target.position);
        }
        const postGuardWaitMs = Math.min(
          Math.max(0, waitMs - Math.max(0, clock() - guardStartedAt)),
          Math.max(0, deadline - clock())
        );
        const slept = postGuardWaitMs === 0 || await sleep(postGuardWaitMs, signal);
        if (!slept || signal?.aborted === true) {
          const afterAbort = capture();
          return done(
            "cancelled",
            "aborted",
            `engageEntity was cancelled during swing cooldown after ${progress.swings} swing(s) (${progress.hitsConfirmed} confirmed hit(s))`,
            false,
            afterAbort,
            true
          );
        }
        const afterWaitBlocker = dispatchBlocker(context, signal, deadline, run.actions.length > 0);
        if (afterWaitBlocker !== null) {
          return done(
            afterWaitBlocker.status,
            afterWaitBlocker.stopReason,
            `engageEntity stopped (${afterWaitBlocker.stopReason}) after ${progress.swings} swing(s) (${progress.hitsConfirmed} confirmed hit(s))`,
            false,
            capture(),
            true
          );
        }
      }
    }

    const swingStartedAt = clock();
    const currentHeld = heldItemOf(current);
    const hitReceipt = await deps.body.actions.hitEntity({
      entityId,
      ...(expectedName === undefined ? {} : { expectedName }),
      ...(signal === undefined ? {} : { signal }),
    });
    const attackEffect = Array.isArray(hitReceipt.observedEffects)
      ? hitReceipt.observedEffects.find((effect) => effect.kind === "entity.attack")
      : undefined;
    const attackAt = typeof attackEffect?.observedAt === "number" && Number.isFinite(attackEffect.observedAt)
      ? attackEffect.observedAt
      : swingStartedAt;
    run.actions.push(actionRef(hitReceipt));
    const invoked = hitReceipt.sdkOutcome !== "not_invoked";
    if (invoked) {
      progress.swings += 1;
      progress.lastAttackAt = attackAt;
      occlusionPolls = 0;
      consecutiveDirectChases = 0;
      consecutiveAquaticChases = 0;
      aquaticStalls = 0;
      strikeOutOfReachRetries = 0;
      if (currentHeld.known) {
        progress.lastStrikeHeld = { known: true, name: currentHeld.item?.name ?? null };
      }
    }
    const captureAfterStrike = () => {
      const snapshot = capture();
      if (invoked && !currentHeld.known) {
        const postHeld = heldItemOf(snapshot);
        if (postHeld.known) {
          progress.lastStrikeHeld = { known: true, name: postHeld.item?.name ?? null };
        }
      }
      return snapshot;
    };

    if (hitReceipt.status === "cancelled") {
      const afterCancel = captureAfterStrike();
      return done(
        "cancelled",
        hitReceipt.stopReason ?? "aborted",
        "engageEntity was cancelled during a strike",
        false,
        afterCancel,
        true
      );
    }
    if (hitReceipt.status === "completed") {
      progress.hitsConfirmed += 1;
    } else if (
      hitReceipt.stopReason === "entity_gone" ||
      hitReceipt.stopReason === "target_not_observed" ||
      hitReceipt.stopReason === "occluded"
    ) {
      const afterGone = captureAfterStrike();
      if (targetHits() > 0 && hitReceipt.stopReason === "entity_gone") {
        return finishTargetNotObserved(afterGone, "entity_gone", true);
      }
      const stopped = await reacquire(afterGone, hitReceipt.stopReason);
      if (stopped !== null) return stopped;
      continue;
    } else if (
      hitReceipt.stopReason === "out_of_reach" &&
      hitReceipt.sdkOutcome === "not_invoked" &&
      strikeOutOfReachRetries < MAX_STRIKE_OUT_OF_REACH_RETRIES &&
      clock() < deadline
    ) {
      strikeOutOfReachRetries += 1;
      run.diagnostics.push(
        `strike retry ${strikeOutOfReachRetries}: target darted out_of_reach before swing`
      );
      const afterMiss = captureAfterStrike();
      const missFeet = feetOf(afterMiss);
      const missTarget = entityById(afterMiss, entityId);
      const missInWater =
        missFeet !== null &&
        isPlayerInWater((positions) => deps.body.readBlocks(positions), afterMiss, missFeet);
      if (
        missInWater &&
        missFeet !== null &&
        missTarget?.position != null &&
        !run.useOffHandShield &&
        deps.body.actions.blocking !== true &&
        distance(missFeet, missTarget.position) <= MELEE_ENGAGE_REACH
      ) {
        const missOxygen = oxygenOf(afterMiss);
        if (missOxygen === null || missOxygen > AQUATIC_CHASE_MIN_OXYGEN) {
          const nudge = await tryAquaticMeleeChase(
            afterMiss,
            missFeet,
            missTarget.position,
            Math.min(AQUATIC_MELEE_CLOSE_PULSE_MS + 150, Math.max(0, deadline - clock()))
          );
          if (nudge.kind === "cancelled") {
            return done(
              "cancelled",
              "aborted",
              "engageEntity was cancelled while closing strike out_of_reach in water",
              false,
              capture(),
              true
            );
          }
        }
      } else if (!missInWater && missTarget?.position != null) {
        // Actively close distance on the next iteration instead of re-swinging in place.
        forceApproachAfterMiss = true;
      }
      continue;
    } else if (
      hitReceipt.status === "unknown" &&
      hitReceipt.sdkOutcome === "returned"
    ) {
      // Mineflayer cannot always observe mob HP changes on non-lethal hits;
      // continue the bounded engagement loop without fabricating a confirmed hit.
      run.diagnostics.push(
        `swing ${progress.swings}: ${hitReceipt.stopReason ?? "damage_not_observable"}`
      );
    } else {
      return done(
        targetHits() > 0
          ? "partial"
          : targetSwings() > 0
            ? "unknown"
            : mapActionReceiptStatus(hitReceipt).status,
        hitReceipt.stopReason ?? "hit_failed",
        `strike stopped (${hitReceipt.stopReason ?? hitReceipt.status}): ${hitReceipt.summary}`,
        false,
        captureAfterStrike()
      );
    }

    const postHit = captureAfterStrike();
    const removalObserved = targetHits() > 0 && hitReceipt.observedEffects.some(
      (effect) =>
        effect.kind === "entity.present" &&
        effect.target === `entity:${entityId}` &&
        effect.observed === null
    );
    if (removalObserved) return finishTargetNotObserved(postHit, "absent after strike", true);
    const postHitTarget = entityById(postHit, entityId);
    if (postHitTarget?.position == null) {
      const stopped = await reacquire(postHit, "absent after strike");
      if (stopped !== null) return stopped;
    }

    if (progress.swings < run.maxSwings && clock() < deadline && targetSwings() < plan.targetSwings) {
      const initialHeld = run.before === null ? null : heldItemOf(run.before).item?.name ?? null;
      const activeItemName =
        heldItemOf(postHit).item?.name ?? run.tool?.item ?? initialHeld;
      const remainingCooldownMs = Math.max(
        0,
        meleeSwingCooldownMsFor(activeItemName) - Math.max(0, clock() - attackAt)
      );
      const waitMs = Math.min(remainingCooldownMs, Math.max(0, deadline - clock()));
      if (waitMs > 0) {
        const guardStartedAt = clock();
        const postHitFeet = feetOf(postHit);
        const postHitInWater =
          postHitFeet !== null &&
          isPlayerInWater((positions) => deps.body.readBlocks(positions), postHit, postHitFeet);
        if (run.useOffHandShield && waitMs >= MIN_SHIELD_RECOVERY_GUARD_MS) {
          const guardSnapshot = postHitTarget?.position == null ? capture() : postHit;
          const aim = entityById(guardSnapshot, entityId)?.position ?? lastPosition;
          if (aim !== null) await raiseOffHandGuard(guardSnapshot, aim);
        } else if (
          !run.useOffHandShield &&
          deps.body.actions.blocking !== true &&
          waitMs >= MIN_COOLDOWN_CHASE_MS &&
          (deps.body.actions.walkWaypoints !== undefined || postHitInWater)
        ) {
          // Close knockback distance during swing recovery instead of standing frozen.
          let chaseSnap = postHit;
          let chaseTarget = postHitTarget;
          let chaseFeet = feetOf(chaseSnap);
          let chaseDist =
            chaseFeet !== null && chaseTarget?.position != null
              ? distance(chaseFeet, chaseTarget.position)
              : null;
          if (chaseDist !== null && chaseDist <= COOLDOWN_CHASE_TRIGGER_DIST) {
            const settleMs = Math.min(COOLDOWN_KNOCKBACK_SETTLE_MS, Math.max(0, waitMs - 100));
            if (settleMs > 0) {
              const settled = await sleep(settleMs, signal);
              if (!settled || signal?.aborted === true) {
                return done(
                  "cancelled",
                  "aborted",
                  `engageEntity was cancelled during swing cooldown after ${progress.swings} swing(s) (${progress.hitsConfirmed} confirmed hit(s))`,
                  false,
                  capture(),
                  true
                );
              }
              chaseSnap = capture();
              const chaseHealth = healthOf(chaseSnap);
              if (run.minHealth !== undefined && chaseHealth !== null && chaseHealth <= run.minHealth) {
                return done(
                  unfinishedStatus(entityById(chaseSnap, entityId)?.position != null),
                  "min_health_reached",
                  `stopped at health ${chaseHealth} (<= minHealth ${run.minHealth}) after ${targetHits()} hit(s)`,
                  false,
                  chaseSnap,
                  true
                );
              }
              chaseTarget = entityById(chaseSnap, entityId);
              chaseFeet = feetOf(chaseSnap);
              chaseDist =
                chaseFeet !== null && chaseTarget?.position != null
                  ? distance(chaseFeet, chaseTarget.position)
                  : null;
            }
          }
          const remainingAfterSettle = Math.min(
            Math.max(0, meleeSwingCooldownMsFor(activeItemName) - Math.max(0, clock() - attackAt)),
            Math.max(0, deadline - clock())
          );
          if (
            chaseFeet !== null &&
            chaseTarget?.position != null &&
            chaseDist !== null &&
            chaseDist > COOLDOWN_CHASE_TRIGGER_DIST &&
            remainingAfterSettle >= 100
          ) {
            lastPosition = chaseTarget.position;
            const chaseInWater = isPlayerInWater(
              (positions) => deps.body.readBlocks(positions),
              chaseSnap,
              chaseFeet
            );
            if (chaseInWater) {
              const chaseOxygen = oxygenOf(chaseSnap);
              if (
                chaseDist <= AQUATIC_MELEE_CHASE_MAX_DIST &&
                remainingAfterSettle >= 150 &&
                (chaseOxygen === null || chaseOxygen > AQUATIC_CHASE_MIN_OXYGEN)
              ) {
                const aquaticChase = await tryAquaticMeleeChase(
                  chaseSnap,
                  chaseFeet,
                  chaseTarget.position,
                  Math.min(420, remainingAfterSettle)
                );
                if (aquaticChase.kind === "cancelled") {
                  return done(
                    "cancelled",
                    "aborted",
                    `engageEntity was cancelled during swing cooldown after ${progress.swings} swing(s) (${progress.hitsConfirmed} confirmed hit(s))`,
                    false,
                    capture(),
                    true
                  );
                }
              }
            } else if (deps.body.actions.walkWaypoints !== undefined) {
              const chase = await tryDirectMeleeChase(
                chaseFeet,
                chaseTarget.position,
                Math.min(420, remainingAfterSettle)
              );
              if (chase.cancelled) {
                return done(
                  "cancelled",
                  "aborted",
                  `engageEntity was cancelled during swing cooldown after ${progress.swings} swing(s) (${progress.hitsConfirmed} confirmed hit(s))`,
                  false,
                  capture(),
                  true
                );
              }
            }
          }
        }
        const postGuardWaitMs = Math.min(
          Math.max(0, meleeSwingCooldownMsFor(activeItemName) - Math.max(0, clock() - attackAt)),
          Math.max(0, waitMs - Math.max(0, clock() - guardStartedAt)),
          Math.max(0, deadline - clock())
        );
        const slept = postGuardWaitMs === 0 || await sleep(postGuardWaitMs, signal);
        if (!slept || signal?.aborted === true) {
          const afterAbort = capture();
          return done(
            "cancelled",
            "aborted",
            `engageEntity was cancelled during swing cooldown after ${progress.swings} swing(s) (${progress.hitsConfirmed} confirmed hit(s))`,
            false,
            afterAbort,
            true
          );
        }
      }
    }
  }

  const after = capture();
  if (signal?.aborted === true) {
    return done(
      "cancelled",
      "aborted",
      `engageEntity was cancelled after ${targetSwings()} swing(s) (${targetHits()} confirmed hit(s))`,
      false,
      after,
      true
    );
  }
  const finalRemovalObserved =
    targetHits() > 0 && after.checkedEntityTracked === false && capabilityScopeCurrent(context);
  if (finalRemovalObserved || entityById(after, entityId)?.position == null) {
    return finishTargetNotObserved(after, "absent at engagement end", finalRemovalObserved);
  }
  const totalBudgetExhausted = progress.swings >= run.maxSwings;
  const timedOut = !totalBudgetExhausted && clock() >= deadline;
  const stopReason = timedOut ? "timeout" : "max_swings_reached";
  return done(
    unfinishedStatus(true),
    stopReason,
    `engaged entity ${entityId} (${targetHits()}/${targetSwings()} hits confirmed; stopped: ${stopReason})`,
    false,
    after,
    totalBudgetExhausted || timedOut
  );
}

/**
 * Shared result assembly for single- and multi-target engagement. Restores or
 * lowers the off-hand guard exactly once, appends observed hazards and main-hand
 * evidence, and freezes the result.
 */
async function finalizeEngagement(
  deps: MinecraftCapabilityDependencies,
  context: MinecraftCapabilityContext,
  before: MinecraftObservationSnapshot | null,
  after: MinecraftObservationSnapshot | null,
  actions: MinecraftCapabilityActionRef[],
  diagnostics: string[],
  progress: EngageProgress,
  options: {
    readonly status: MinecraftCapabilityStatus;
    readonly stopReason: string | null;
    readonly summary: string;
    readonly targetRemoved: boolean;
    readonly entityId: number;
    readonly expectedName: string | null;
    readonly callerHadOffHandGuard: boolean;
    readonly useOffHandShield: boolean;
    readonly initialShield: Record<string, unknown> | null;
    readonly signal: AbortSignal | undefined;
    readonly capture: () => MinecraftObservationSnapshot;
    readonly targetResults?: readonly MinecraftEngageTargetOutcome[];
  }
): Promise<MinecraftEngageEntityResult> {
  let resultSnapshot = after;
  const { actions: bodyActions } = deps.body;
  if (options.callerHadOffHandGuard && options.useOffHandShield) {
    if (bodyActions.blocking !== true && bodyActions.shieldGuard !== undefined &&
      options.status !== "cancelled" && options.signal?.aborted !== true && capabilityScopeCurrent(context)) {
      const exitSnap = resultSnapshot ?? options.capture();
      if (exitSnap.onlineState === "online" && (healthOf(exitSnap) ?? 0) > 0 && readOffHandShield(exitSnap) !== null) {
        const restored = await bodyActions.shieldGuard({
          state: "raise",
          hand: "off-hand",
          inventorySlot: 45,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        actions.push(actionRef(restored));
        if (restored.status === "completed") progress.shieldRaises += 1;
        else diagnostics.push(`shield restore: ${restored.summary}`);
        resultSnapshot = options.capture();
      }
    }
  } else if (progress.guardRaisedByEngagement && bodyActions.blocking === true && bodyActions.shieldGuard !== undefined) {
    // Release even if the caller's signal has already aborted.
    const lowered = await bodyActions.shieldGuard({ state: "lower", hand: "off-hand" });
    actions.push(actionRef(lowered));
    if (lowered.status !== "completed") diagnostics.push(`shield release: ${lowered.summary}`);
    resultSnapshot = options.capture();
  }
  const beforeWear = finiteNumber(options.initialShield?.durabilityUsed);
  const afterWear = beforeWear === null || resultSnapshot === null
    ? null
    : finiteNumber(readOffHandShield(resultSnapshot)?.durabilityUsed);
  const shieldWearDelta = beforeWear === null || afterWear === null
    ? null
    : finiteNumber(afterWear - beforeWear);
  const snap = resultSnapshot ?? before;
  let observedHeld = progress.swings > 0 ? progress.lastStrikeHeld : null;
  if (observedHeld === null && snap !== null) {
    const snapHeld = heldItemOf(snap);
    if (snapHeld.known) observedHeld = { known: true, name: snapHeld.item?.name ?? null };
  }
  let summary = options.summary;
  if (progress.swings > 0 && observedHeld !== null) {
    summary += observedHeld.name === null ? " (bare-handed)" : ` (with main-hand ${observedHeld.name})`;
  }
  if (progress.shieldRaises > 0 || (shieldWearDelta !== null && shieldWearDelta > 0)) {
    const raisesPart = `${progress.shieldRaises} raise${progress.shieldRaises === 1 ? "" : "s"}`;
    const wearPart = shieldWearDelta !== null && shieldWearDelta > 0 ? `, -${shieldWearDelta} dur` : "";
    summary += ` [shield: ${raisesPart}${wearPart}]`;
  }
  const finalHealth = snap === null ? null : healthOf(snap);
  const feet = snap === null ? null : feetOf(snap);
  const entity = snap === null || options.targetRemoved ? null : entityById(snap, options.entityId);
  const finalDistance =
    feet !== null && entity?.position !== null && entity?.position !== undefined
      ? Math.round(distance(feet, entity.position) * 100) / 100
      : null;
  if (snap?.onlineState === "online") {
    const hazards: string[] = [];
    if (booleanValue(snap, "self.on_fire") === true) hazards.push("player is burning");
    if (booleanValue(snap, "self.in_lava") === true) hazards.push("player is in lava");
    if (feet !== null) {
      // Body and support are sampled at y + 0.5 and y - 0.05. Select the cell containing the feet.
      const key = Math.floor(feet.y + 0.5) === Math.floor(feet.y) ? "world.body_cell_block" : "world.support_block";
      const state = jsonValue(snap, key, "minecraft.block_state.v1");
      const block = isRecord(state) ? state.name : stringValue(snap, key);
      if (block === "fire" || block === "soul_fire" || block === "lava") hazards.push(`${block} at feet`);
    }
    if (hazards.length > 0) {
      const detail = hazards.join(", ");
      diagnostics.push(detail);
      summary += `. Observed hazard: ${detail}`;
    }
  }
  return Object.freeze({
    ...capabilityResultBase(context, {
      status: options.status,
      stopReason: options.stopReason,
      summary,
      beforeCaptureId: before?.captureId ?? null,
      afterCaptureId: resultSnapshot?.captureId ?? null,
      actions,
      diagnostics,
    }),
    entityId: options.entityId,
    expectedName: options.expectedName,
    swings: progress.swings,
    hitsConfirmed: progress.hitsConfirmed,
    targetRemoved: options.targetRemoved,
    finalDistance,
    finalHealth,
    heldItem: observedHeld?.name ?? null,
    ...(options.useOffHandShield && { shieldRaises: progress.shieldRaises }),
    ...(shieldWearDelta === null ? {} : { shieldWearDelta }),
    ...(options.targetResults === undefined
      ? {}
      : { targetResults: Object.freeze([...options.targetResults]) }),
  });
}

/** Validates caller-supplied target specs and rejects duplicate ids. */
function readEngageTargetSpecs(
  targets: readonly unknown[]
): readonly MinecraftEngageTargetSpec[] {
  const seen = new Set<number>();
  return targets.map((entry, index): MinecraftEngageTargetSpec => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new TypeError(`targets[${index}] must be an object`);
    }
    const record = entry as Record<string, unknown>;
    if (!Number.isInteger(record.entityId) || (record.entityId as number) < 0) {
      throw new TypeError(`targets[${index}].entityId must be a non-negative integer`);
    }
    const entityId = record.entityId as number;
    if (seen.has(entityId)) {
      throw new TypeError(`targets must not contain duplicate entityId ${entityId}`);
    }
    seen.add(entityId);
    const expectedName = record.expectedName === undefined
      ? undefined
      : nonEmptyString(record.expectedName, `targets[${index}].expectedName`);
    const maxSwings = record.maxSwings === undefined
      ? undefined
      : boundedInteger(record.maxSwings, `targets[${index}].maxSwings`, 1, 12, 8);
    return Object.freeze({
      entityId,
      ...(expectedName === undefined ? {} : { expectedName }),
      ...(maxSwings === undefined ? {} : { maxSwings }),
    });
  });
}

function rejectedEngageResult(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftEngageEntityRequest,
  message: string
): MinecraftEngageEntityResult {
  const context = createCapabilityContext(deps.body, deps);
  return Object.freeze({
    ...capabilityResultBase(context, {
      status: "rejected",
      stopReason: "invalid_input",
      summary: message,
      beforeCaptureId: null,
      afterCaptureId: null,
      actions: [],
      diagnostics: [],
    }),
    entityId: request.entityId ?? -1,
    expectedName: request.expectedName ?? null,
    swings: 0,
    hitsConfirmed: 0,
    targetRemoved: false,
    finalDistance: null,
    finalHealth: null,
    heldItem: null,
    ...(request.targets === undefined
      ? {}
      : { targetResults: Object.freeze([] as MinecraftEngageTargetOutcome[]) }),
  });
}

/**
 * Controlled, Agent-delegated melee engagement against one exact entity ID or
 * an ordered caller-selected target list.
 *
 * Execution assistance only: acts strictly on the caller-selected `entityId`
 * or `targets` in their given order, and optional explicit `tool` and
 * `useOffHandShield`. Never selects, discovers, reorders or switches to any
 * entity not requested, equips an unrequested weapon, or runs a flee/eat/rescue
 * strategy. Stops early on target disappearance, navigation block, caller
 * `minHealth`, `maxSwings`, `maxDurationMs`, or abort signal.
 */
export async function engageEntity(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftEngageEntityRequest
): Promise<MinecraftEngageEntityResult> {
  try {
    if (request.entityId !== undefined && request.targets !== undefined) {
      throw new TypeError("provide either entityId or targets, not both");
    }
    if (request.entityId === undefined && request.targets === undefined) {
      throw new TypeError("either entityId or targets is required");
    }
  } catch (error) {
    return rejectedEngageResult(
      deps,
      request,
      error instanceof Error ? error.message : String(error)
    );
  }
  if (request.targets !== undefined) return engageTargetSequence(deps, request);
  return engageSingleTarget(
    deps,
    request as MinecraftEngageEntityRequest & { readonly entityId: number }
  );
}

async function engageSingleTarget(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftEngageEntityRequest & { readonly entityId: number }
): Promise<MinecraftEngageEntityResult> {
  const context = createCapabilityContext(deps.body, deps);
  const clock = deps.now ?? Date.now;
  let before: MinecraftObservationSnapshot | null = null;
  const actions: MinecraftCapabilityActionRef[] = [];
  const diagnostics: string[] = [];
  const progress: EngageProgress = {
    swings: 0,
    hitsConfirmed: 0,
    lastAttackAt: null,
    lastStrikeHeld: null,
    shieldRaises: 0,
    guardRaisedByEngagement: false,
  };
  let useOffHandShield = false;
  let callerHadOffHandGuard = false;
  let initialShield: Record<string, unknown> | null = null;

  const captureTargetSnapshot = () =>
    deps.body.captureSnapshot({
      includeNotableBlocks: false,
      checkEntityTrackedId: request.entityId,
    });

  const finish = (
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    targetRemoved: boolean,
    after: MinecraftObservationSnapshot | null
  ): Promise<MinecraftEngageEntityResult> =>
    finalizeEngagement(deps, context, before, after, actions, diagnostics, progress, {
      status,
      stopReason,
      summary,
      targetRemoved,
      entityId: request.entityId,
      expectedName: request.expectedName ?? null,
      callerHadOffHandGuard,
      useOffHandShield,
      initialShield,
      signal: request.signal,
      capture: captureTargetSnapshot,
    });

  try {
    if (!Number.isInteger(request.entityId) || request.entityId < 0) {
      throw new TypeError("entityId must be a non-negative integer");
    }
    if (request.useOffHandShield !== undefined && typeof request.useOffHandShield !== "boolean") {
      throw new TypeError("useOffHandShield must be a boolean");
    }
    if (
      request.onTargetUnavailable !== undefined &&
      request.onTargetUnavailable !== "stop" &&
      request.onTargetUnavailable !== "skip"
    ) {
      throw new TypeError('onTargetUnavailable must be "stop" or "skip"');
    }
    useOffHandShield = request.useOffHandShield ?? false;
    const delegationId = nonEmptyString(request.delegationId, "delegationId");
    const expectedName =
      request.expectedName === undefined
        ? undefined
        : nonEmptyString(request.expectedName, "expectedName");
    const maxSwings = boundedInteger(request.maxSwings, "maxSwings", 1, 32, 8);
    const maxDurationMs = boundedInteger(
      request.maxDurationMs,
      "maxDurationMs",
      1_000,
      30_000,
      10_000
    );
    const minHealth =
      request.minHealth === undefined
        ? undefined
        : boundedNumber(request.minHealth, "minHealth", 0, 19, 0);
    if (request.tool !== undefined) {
      nonEmptyString(request.tool.item, "tool.item");
      if (request.tool.inventorySlot !== undefined) {
        boundedInteger(request.tool.inventorySlot, "tool.inventorySlot", 0, 45, 0);
      }
    }

    before = captureTargetSnapshot();
    callerHadOffHandGuard = deps.body.actions.blocking === true && readOffHandShield(before) !== null;
    if (useOffHandShield) {
      initialShield = readOffHandShield(before);
      if (initialShield === null) {
        return finish(
          "blocked",
          "missing_offhand_shield",
          "useOffHandShield requires a shield equipped in off-hand (slot 45)",
          false,
          before
        );
      }
    }
    const initialHealth = healthOf(before);
    if (minHealth !== undefined && initialHealth !== null && initialHealth <= minHealth) {
      return finish(
        "blocked",
        "min_health_reached",
        initialHealth === 0
          ? `player health is 0 (dead) and is at or below minHealth ${minHealth} before engaging`
          : `health ${initialHealth} is at or below minHealth ${minHealth} before engaging`,
        false,
        before
      );
    }

    const observedEntities = entityViews(before);
    const initialEntity = observedEntities.find((entity) => entity.entityId === String(request.entityId));
    if (initialEntity === undefined || initialEntity.position === null) {
      const nearby = observedEntities
        .filter((entity) => entity.position !== null)
        .sort((left, right) => Number(right.type === "hostile") - Number(left.type === "hostile"))
        .slice(0, 3)
        .map(({ name, type, entityId, distance }) =>
          `${name ?? type ?? "unknown"} id=${entityId}${distance === null ? "" : ` ${distance.toFixed(1)}m`}`
        );
      const nearbyDetail = nearby.length === 0
        ? "no nearby entities currently observed"
        : `nearby observed: ${nearby.join(", ")}`;
      return finish(
        "blocked",
        "target_not_observed",
        `entity ${request.entityId} is not currently observed (${nearbyDetail})`,
        false,
        before
      );
    }
    if (expectedName !== undefined && !entityMatchesName(initialEntity, expectedName)) {
      return finish(
        "blocked",
        "target_mismatch",
        `entity ${request.entityId} is ${initialEntity.name ?? "unknown"}, expected ${expectedName}`,
        false,
        before
      );
    }

    const blockedBefore = dispatchBlocker(context, request.signal, undefined, false);
    if (blockedBefore !== null) {
      return finish(
        blockedBefore.status,
        blockedBefore.stopReason,
        "engageEntity stopped before starting",
        false,
        before
      );
    }

    if (request.tool !== undefined) {
      const held = heldItemOf(before);
      if (held.item?.name !== request.tool.item) {
        const equipReceipt = await deps.body.actions.equip({
          item: request.tool.item,
          destination: "hand",
          ...(request.tool.inventorySlot === undefined
            ? {}
            : { inventorySlot: request.tool.inventorySlot }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        actions.push(actionRef(equipReceipt));
        if (equipReceipt.status !== "completed") {
          const afterEquip = captureTargetSnapshot();
          const mapped = mapActionReceiptStatus(equipReceipt);
          return finish(
            mapped.status,
            equipReceipt.stopReason ?? "tool_equip_failed",
            `failed to equip requested weapon ${request.tool.item}: ${equipReceipt.summary}`,
            false,
            afterEquip
          );
        }
      }
    }

    const run: EngageRun = {
      deps,
      context,
      clock,
      delegationId,
      signal: request.signal,
      deadline: clock() + maxDurationMs,
      maxSwings,
      minHealth,
      tool: request.tool,
      useOffHandShield,
      before,
      progress,
      actions,
      diagnostics,
      capture: captureTargetSnapshot,
    };
    const outcome = await runEngageTarget(run, {
      entityId: request.entityId,
      expectedName,
      targetSwings: maxSwings,
      initialPosition: initialEntity.position,
    });
    return finish(
      outcome.status,
      outcome.stopReason,
      outcome.summary,
      outcome.targetRemoved,
      outcome.snapshot
    );
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      false,
      before
    );
  }
}

async function engageTargetSequence(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftEngageEntityRequest
): Promise<MinecraftEngageEntityResult> {
  const context = createCapabilityContext(deps.body, deps);
  const clock = deps.now ?? Date.now;
  let before: MinecraftObservationSnapshot | null = null;
  const actions: MinecraftCapabilityActionRef[] = [];
  const diagnostics: string[] = [];
  const progress: EngageProgress = {
    swings: 0,
    hitsConfirmed: 0,
    lastAttackAt: null,
    lastStrikeHeld: null,
    shieldRaises: 0,
    guardRaisedByEngagement: false,
  };
  const outcomes: MinecraftEngageTargetOutcome[] = [];
  let useOffHandShield = false;
  let callerHadOffHandGuard = false;
  let initialShield: Record<string, unknown> | null = null;
  let plannedEntityId = -1;
  let plannedExpectedName: string | null = null;
  let currentEntityId = -1;

  const captureTargetSnapshot = () =>
    deps.body.captureSnapshot({
      includeNotableBlocks: false,
      checkEntityTrackedId: currentEntityId,
    });

  const finish = (
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    targetRemoved: boolean,
    after: MinecraftObservationSnapshot | null
  ): Promise<MinecraftEngageEntityResult> =>
    finalizeEngagement(deps, context, before, after, actions, diagnostics, progress, {
      status,
      stopReason,
      summary,
      targetRemoved,
      entityId: plannedEntityId,
      expectedName: plannedExpectedName,
      callerHadOffHandGuard,
      useOffHandShield,
      initialShield,
      signal: request.signal,
      capture: captureTargetSnapshot,
      targetResults: outcomes,
    });

  try {
    if (request.useOffHandShield !== undefined && typeof request.useOffHandShield !== "boolean") {
      throw new TypeError("useOffHandShield must be a boolean");
    }
    if (
      request.onTargetUnavailable !== undefined &&
      request.onTargetUnavailable !== "stop" &&
      request.onTargetUnavailable !== "skip"
    ) {
      throw new TypeError('onTargetUnavailable must be "stop" or "skip"');
    }
    const onTargetUnavailable = request.onTargetUnavailable ?? "skip";
    const delegationId = nonEmptyString(request.delegationId, "delegationId");
    if (request.expectedName !== undefined) {
      throw new TypeError(
        "expectedName cannot be combined with targets; set expectedName on each target entry"
      );
    }
    if (!Array.isArray(request.targets) || request.targets.length < 1 || request.targets.length > 8) {
      throw new TypeError("targets must be an array of 1 to 8 target specs");
    }
    const specs = readEngageTargetSpecs(request.targets);
    const maxSwings = boundedInteger(
      request.maxSwings,
      "maxSwings",
      1,
      32,
      Math.min(32, specs.length * 8)
    );
    const maxDurationMs = boundedInteger(
      request.maxDurationMs,
      "maxDurationMs",
      1_000,
      30_000,
      Math.min(30_000, specs.length * 10_000)
    );
    const minHealth =
      request.minHealth === undefined
        ? undefined
        : boundedNumber(request.minHealth, "minHealth", 0, 19, 0);
    if (request.tool !== undefined) {
      nonEmptyString(request.tool.item, "tool.item");
      if (request.tool.inventorySlot !== undefined) {
        boundedInteger(request.tool.inventorySlot, "tool.inventorySlot", 0, 45, 0);
      }
    }
    plannedEntityId = specs[0]?.entityId ?? -1;
    plannedExpectedName = specs[0]?.expectedName ?? null;

    before = captureTargetSnapshot();
    callerHadOffHandGuard = deps.body.actions.blocking === true && readOffHandShield(before) !== null;
    if (request.useOffHandShield === true) {
      useOffHandShield = true;
      initialShield = readOffHandShield(before);
      if (initialShield === null) {
        return finish(
          "blocked",
          "missing_offhand_shield",
          "useOffHandShield requires a shield equipped in off-hand (slot 45)",
          false,
          before
        );
      }
    }
    const initialHealth = healthOf(before);
    if (minHealth !== undefined && initialHealth !== null && initialHealth <= minHealth) {
      return finish(
        "blocked",
        "min_health_reached",
        initialHealth === 0
          ? `player health is 0 (dead) and is at or below minHealth ${minHealth} before engaging`
          : `health ${initialHealth} is at or below minHealth ${minHealth} before engaging`,
        false,
        before
      );
    }

    const blockedBefore = dispatchBlocker(context, request.signal, undefined, false);
    if (blockedBefore !== null) {
      return finish(
        blockedBefore.status,
        blockedBefore.stopReason,
        "engageEntity stopped before starting",
        false,
        before
      );
    }

    if (request.tool !== undefined) {
      const held = heldItemOf(before);
      if (held.item?.name !== request.tool.item) {
        const equipReceipt = await deps.body.actions.equip({
          item: request.tool.item,
          destination: "hand",
          ...(request.tool.inventorySlot === undefined
            ? {}
            : { inventorySlot: request.tool.inventorySlot }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        actions.push(actionRef(equipReceipt));
        if (equipReceipt.status !== "completed") {
          const afterEquip = captureTargetSnapshot();
          const mapped = mapActionReceiptStatus(equipReceipt);
          return finish(
            mapped.status,
            equipReceipt.stopReason ?? "tool_equip_failed",
            `failed to equip requested weapon ${request.tool.item}: ${equipReceipt.summary}`,
            false,
            afterEquip
          );
        }
      }
    }

    const run: EngageRun = {
      deps,
      context,
      clock,
      delegationId,
      signal: request.signal,
      deadline: clock() + maxDurationMs,
      maxSwings,
      minHealth,
      tool: request.tool,
      useOffHandShield,
      before,
      progress,
      actions,
      diagnostics,
      capture: captureTargetSnapshot,
    };

    let terminalStatus: MinecraftCapabilityStatus | null = null;
    let terminalStopReason: string | null = null;
    let lastAfter: MinecraftObservationSnapshot | null = before;

    for (const spec of specs) {
      // The tracked-id capture follows the candidate, but `entityId` on the
      // result only advances once this target is actually attempted.
      currentEntityId = spec.entityId;

      const blocker = dispatchBlocker(context, request.signal, run.deadline, actions.length > 0);
      if (blocker !== null) {
        terminalStatus = blocker.status;
        terminalStopReason = blocker.stopReason;
        lastAfter = captureTargetSnapshot();
        break;
      }
      if (progress.swings >= maxSwings) {
        terminalStatus = "partial";
        terminalStopReason = "max_swings_reached";
        lastAfter = captureTargetSnapshot();
        break;
      }
      const preSnapshot = captureTargetSnapshot();
      lastAfter = preSnapshot;
      if (preSnapshot.onlineState !== "online") {
        terminalStatus = "unknown";
        terminalStopReason = preSnapshot.onlineState === "unknown" ? "connection_unknown" : "offline";
        break;
      }
      const preHealth = healthOf(preSnapshot);
      if (minHealth !== undefined && preHealth !== null && preHealth <= minHealth) {
        terminalStatus = progress.swings > 0 ? "partial" : "blocked";
        terminalStopReason = "min_health_reached";
        break;
      }

      // From here this target is attempted, so it becomes the reported target.
      plannedEntityId = spec.entityId;
      plannedExpectedName = spec.expectedName ?? null;

      const view = entityById(preSnapshot, spec.entityId);
      if (view === null || view.position === null) {
        outcomes.push(Object.freeze({
          entityId: spec.entityId,
          expectedName: spec.expectedName ?? null,
          status: "blocked",
          stopReason: "target_not_observed",
          summary: `entity ${spec.entityId} is not currently observed`,
          swings: 0,
          hitsConfirmed: 0,
          targetRemoved: false,
          finalDistance: null,
        }));
        if (onTargetUnavailable === "stop") {
          terminalStatus = "blocked";
          terminalStopReason = "target_not_observed";
          break;
        }
        continue;
      }
      if (spec.expectedName !== undefined && !entityMatchesName(view, spec.expectedName)) {
        outcomes.push(Object.freeze({
          entityId: spec.entityId,
          expectedName: spec.expectedName,
          status: "blocked",
          stopReason: "target_mismatch",
          summary: `entity ${spec.entityId} is ${view.name ?? "unknown"}, expected ${spec.expectedName}`,
          swings: 0,
          hitsConfirmed: 0,
          targetRemoved: false,
          finalDistance: engageFinalDistance(preSnapshot, spec.entityId),
        }));
        if (onTargetUnavailable === "stop") {
          terminalStatus = "blocked";
          terminalStopReason = "target_mismatch";
          break;
        }
        continue;
      }

      const startSwings = progress.swings;
      const startHits = progress.hitsConfirmed;
      const attempt = await runEngageTarget(run, {
        entityId: spec.entityId,
        expectedName: spec.expectedName,
        targetSwings: Math.min(spec.maxSwings ?? 8, maxSwings - progress.swings),
        initialPosition: view.position,
        delegationPrefix: `${delegationId}:target-${spec.entityId}`,
      });
      lastAfter = attempt.snapshot ?? lastAfter;
      outcomes.push(Object.freeze({
        entityId: spec.entityId,
        expectedName: spec.expectedName ?? null,
        status: attempt.status,
        stopReason: attempt.stopReason,
        summary: attempt.summary,
        swings: progress.swings - startSwings,
        hitsConfirmed: progress.hitsConfirmed - startHits,
        targetRemoved: attempt.targetRemoved,
        finalDistance: engageFinalDistance(
          attempt.snapshot,
          attempt.targetRemoved ? null : spec.entityId
        ),
      }));
      if (attempt.sequenceStop) {
        terminalStatus = attempt.status;
        terminalStopReason = attempt.stopReason;
        break;
      }
      if (!attempt.targetRemoved && onTargetUnavailable === "stop") {
        terminalStatus = attempt.status;
        terminalStopReason = attempt.stopReason;
        break;
      }
    }

    const targetRemoved = outcomes.length === specs.length &&
      outcomes.every((outcome) => outcome.targetRemoved);

    let status: MinecraftCapabilityStatus;
    let stopReason: string | null;
    if (terminalStatus === "cancelled") {
      status = "cancelled";
      stopReason = terminalStopReason;
    } else if (
      terminalStopReason === "scope_changed" ||
      terminalStopReason === "offline" ||
      terminalStopReason === "connection_unknown"
    ) {
      status = "unknown";
      stopReason = terminalStopReason;
    } else if (targetRemoved) {
      status = "completed";
      stopReason = null;
    } else {
      const anyRemoved = outcomes.some((outcome) => outcome.targetRemoved);
      const anyUnknown = outcomes.some((outcome) => outcome.status === "unknown");
      const purelyUnknown = outcomes.length > 0 &&
        outcomes.every((outcome) => outcome.status === "unknown");
      const lastFailed = [...outcomes].reverse().find(
        (outcome) => outcome.status !== "completed" && outcome.stopReason !== null
      );
      if (anyRemoved || progress.hitsConfirmed > 0 || (progress.swings > 0 && !purelyUnknown)) {
        status = "partial";
        stopReason = terminalStopReason ?? lastFailed?.stopReason ?? "partial_targets_completed";
      } else if (anyUnknown) {
        status = "unknown";
        stopReason = terminalStopReason ?? lastFailed?.stopReason ?? "unknown";
      } else {
        status = "blocked";
        stopReason = terminalStopReason ?? lastFailed?.stopReason ?? "blocked";
      }
    }

    const removedCount = outcomes.filter((outcome) => outcome.targetRemoved).length;
    let summary =
      `engaged ${outcomes.length}/${specs.length} requested targets ` +
      `(${removedCount} removed, ${progress.hitsConfirmed}/${progress.swings} hits confirmed)`;
    if (stopReason !== null) summary += `; stopped: ${stopReason}`;

    return finish(status, stopReason, summary, targetRemoved, lastAfter);
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      false,
      before
    );
  }
}
