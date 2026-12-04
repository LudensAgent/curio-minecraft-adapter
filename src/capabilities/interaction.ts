/**
 * B10 pickup of one caller-identified drop.
 *
 * The drop must be currently observed with a known item identity. Land
 * approach delegates to B09; pickup completion requires both the entity
 * disappearing from current observation and a matching inventory increase.
 * Seeing a drop is not a pickup, and an unreadable inventory is not zero.
 */

import { finiteNumber, isRecord, normalizeYaw } from "../actions/targets.ts";
import { isCarriedEdibleItem, summarizeCarriedEdibleItems } from "../perception/food.ts";
import type { MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import type { MinecraftTravelRequest } from "../navigation/types.ts";
import type {
  MinecraftObserveEntitiesRequest,
  MinecraftObserveEntitiesResult,
  MinecraftCapabilityStatus,
  MinecraftCapabilityVec3,
  MinecraftEngageEntityRequest,
  MinecraftEngageEntityResult,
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
  jsonValue,
  numberValue,
  stringValue,
  observationOf,
  isWaterBlock,
  usableInventoryCapacityFor,
} from "./observe.ts";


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
    before = deps.body.captureSnapshot();
    const entity = entityById(before, request.entityId);
    if (entity === null || entity.position === null) {
      return finish(
        "blocked",
        "drop_not_observed",
        `drop entity ${request.entityId} is not observed in the current capture (it may already have been auto-collected into inventory or despawned; check inventory before retrying)`,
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
    navigationCalled = true;
    const dropCell = {
      x: Math.floor(entity.position.x),
      y: Math.floor(entity.position.y),
      z: Math.floor(entity.position.z),
    };
    const defaultPickupBudget = {
      maxWallTimeMs: 12_000,
      maxSearchNodes: 1_200,
      maxSearchEdges: 6_400,
    };
    const approach: MinecraftTravelRequest = {
      delegationId,
      target: {
        kind: "cell",
        position: dropCell,
      },
      // An adjacent stance can collect drops on non-standable ledges.
      arrival: { kind: "near", radius: 1.25, metric: "3d" },
      allowedModes: ["walk", "step", "drop", "jump"],
      budget: request.budget ?? defaultPickupBudget,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    };
    const travel = async (leg: MinecraftTravelRequest) => {
      const result = await navigation.travelTo(leg);
      actions.push(...result.actions.map(actionRef));
      const snapshot = deps.body.captureSnapshot();
      return { result, snapshot, blocker: dispatchBlocker(context, request.signal, undefined, true) };
    };
    const approachStart = context.now();
    let leg = await travel(approach);
    const feet = feetOf(leg.snapshot);
    const observedDrop = entityById(leg.snapshot, request.entityId);
    const drop = observedDrop?.position;
    if (
      leg.blocker === null && leg.result.status === "ARRIVED" &&
      feet && drop && observedDrop.item?.name === item && outsidePickupReach(feet, drop)
    ) {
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
    const { result: navigationResult, snapshot: afterNav, blocker: postNavigation } = leg;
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
      const candidate = deps.body.captureSnapshot();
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
      requestedWaitMs: fields.maxWaitMs,
      heldBefore: fields.heldBefore,
      heldAfter: fields.heldAfter,
    });
  }

  try {
    if (request.aim !== undefined) assertBlockPosition(request.aim, "aim");
    const maxWaitMs = boundedInteger(request.maxWaitMs, "maxWaitMs", 1000, 30_000, 25_000);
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
        const rawPitch = Math.atan2(targetPoint.y - (feet.y + 1.62), Math.max(0.001, horiz));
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
        (receipt.status === "partial" && (receipt.stopReason === "no_bite" || receipt.stopReason === "bobber_lost"));
      return finish(
        mapped.status,
        mapped.stopReason,
        receipt.summary,
        {
          usePerformed,
          biteObserved,
          biteSignal,
          caughtItems,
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
  return { ...capabilityResultBase(context, { ...capture, status: "completed", stopReason: null,
    summary: preview.length === 0 ? summary : `${summary}: [${preview.join(", ")}]` }),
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

const MELEE_ENGAGE_REACH = 3.2;
const ENGAGE_APPROACH_RADIUS = 2.2;
const MELEE_SWING_COOLDOWN_MS = 600;
// Allow the five-tick activation warmup and at least two ticks of active blocking.
const MIN_SHIELD_RECOVERY_GUARD_MS = 350;
const SHIELD_GUARD_AIM_TOLERANCE_RAD = 0.35;
const MAX_ENGAGE_APPROACH_ATTEMPTS = 6;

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

/**
 * Controlled, Agent-delegated melee engagement against one exact entity ID.
 *
 * Execution assistance only: acts strictly on the caller-selected `entityId`
 * and optional explicit `tool` and `useOffHandShield`. Never selects or switches
 * targets, equips an unrequested weapon, or runs a flee/eat/rescue strategy.
 * Stops early on target disappearance, navigation block, caller `minHealth`,
 * `maxSwings`, `maxDurationMs`, or abort signal.
 */
export async function engageEntity(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftEngageEntityRequest
): Promise<MinecraftEngageEntityResult> {
  const context = createCapabilityContext(deps.body, deps);
  const clock = deps.now ?? Date.now;
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];
  const diagnostics: string[] = [];
  let swings = 0;
  let hitsConfirmed = 0;
  let lastStrikeHeld: { known: boolean; name: string | null } | null = null;
  let useOffHandShield = false;
  let shieldRaises = 0;
  let guardRaisedByEngagement = false;
  let callerHadOffHandGuard = false;

  const captureTargetSnapshot = () => deps.body.captureSnapshot({
    includeNotableBlocks: false,
    checkEntityTrackedId: request.entityId,
  });
  const offHandShieldOf = (snapshot: MinecraftObservationSnapshot) => {
    const stack = jsonValue(snapshot, "inventory.slot.45", "minecraft.inventory_slot.v1");
    return isRecord(stack) && stack.name === "shield" ? stack : null;
  };
  let initialShield: ReturnType<typeof offHandShieldOf> = null;

  const finish = async (
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    targetRemoved: boolean,
    after: MinecraftObservationSnapshot | null
  ): Promise<MinecraftEngageEntityResult> => {
    const { actions: bodyActions } = deps.body;
    if (callerHadOffHandGuard && useOffHandShield) {
      if (bodyActions.blocking !== true && bodyActions.shieldGuard !== undefined &&
        status !== "cancelled" && request.signal?.aborted !== true && capabilityScopeCurrent(context)) {
        const exitSnap = after ?? captureTargetSnapshot();
        if (exitSnap.onlineState === "online" && (healthOf(exitSnap) ?? 0) > 0 && offHandShieldOf(exitSnap) !== null) {
          const restored = await bodyActions.shieldGuard({
            state: "raise",
            hand: "off-hand",
            inventorySlot: 45,
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          });
          actions.push(actionRef(restored));
          if (restored.status === "completed") shieldRaises += 1;
          else diagnostics.push(`shield restore: ${restored.summary}`);
          after = captureTargetSnapshot();
        }
      }
    } else if (guardRaisedByEngagement && bodyActions.blocking === true && bodyActions.shieldGuard !== undefined) {
      // Release even if the caller's signal has already aborted.
      const lowered = await bodyActions.shieldGuard({ state: "lower", hand: "off-hand" });
      actions.push(actionRef(lowered));
      if (lowered.status !== "completed") diagnostics.push(`shield release: ${lowered.summary}`);
      after = captureTargetSnapshot();
    }
    const beforeWear = finiteNumber(initialShield?.durabilityUsed);
    const afterWear = beforeWear === null || after === null
      ? null
      : finiteNumber(offHandShieldOf(after)?.durabilityUsed);
    const shieldWearDelta = beforeWear === null || afterWear === null ? null : finiteNumber(afterWear - beforeWear);
    const snap = after ?? before;
    let observedHeld = swings > 0 ? lastStrikeHeld : null;
    if (observedHeld === null && snap !== null) {
      const snapHeld = heldItemOf(snap);
      if (snapHeld.known) observedHeld = { known: true, name: snapHeld.item?.name ?? null };
    }
    if (swings > 0 && observedHeld !== null) {
      summary += observedHeld.name === null ? " (bare-handed)" : ` (with main-hand ${observedHeld.name})`;
    }
    const finalHealth = snap === null ? null : healthOf(snap);
    const feet = snap === null ? null : feetOf(snap);
    const entity = snap === null || targetRemoved ? null : entityById(snap, request.entityId);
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
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
        diagnostics,
      }),
      entityId: request.entityId,
      expectedName: request.expectedName ?? null,
      swings,
      hitsConfirmed,
      targetRemoved,
      finalDistance,
      finalHealth,
      heldItem: observedHeld?.name ?? null,
      ...(useOffHandShield && { shieldRaises }),
      ...(shieldWearDelta === null ? {} : { shieldWearDelta }),
    });
  };

  try {
    if (!Number.isInteger(request.entityId) || request.entityId < 0) {
      throw new TypeError("entityId must be a non-negative integer");
    }
    if (request.useOffHandShield !== undefined && typeof request.useOffHandShield !== "boolean") {
      throw new TypeError("useOffHandShield must be a boolean");
    }
    useOffHandShield = request.useOffHandShield ?? false;
    const delegationId = nonEmptyString(request.delegationId, "delegationId");
    const expectedName =
      request.expectedName === undefined
        ? undefined
        : nonEmptyString(request.expectedName, "expectedName");
    const maxSwings = boundedInteger(request.maxSwings, "maxSwings", 1, 12, 8);
    const maxDurationMs = boundedInteger(
      request.maxDurationMs,
      "maxDurationMs",
      1_000,
      15_000,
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
    callerHadOffHandGuard = deps.body.actions.blocking === true && offHandShieldOf(before) !== null;
    if (useOffHandShield) {
      initialShield = offHandShieldOf(before);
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
    if (
      minHealth !== undefined &&
      initialHealth !== null &&
      initialHealth <= minHealth
    ) {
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
    if (
      expectedName !== undefined &&
      !entityMatchesName(initialEntity, expectedName)
    ) {
      return finish(
        "blocked",
        "target_mismatch",
        `entity ${request.entityId} is ${initialEntity.name ?? "unknown"}, expected ${expectedName}`,
        false,
        before
      );
    }

    const blockedBefore = dispatchBlocker(
      context,
      request.signal,
      undefined,
      false
    );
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

    // When the target is still observed present in the post-action snapshot,
    // dispatched swings are observed partial progress rather than an unreadable
    // effect boundary ("unknown" is reserved for lost or unreadable state).
    const unfinishedStatus = (targetObserved: boolean) =>
      hitsConfirmed > 0
        ? "partial"
        : swings > 0
          ? targetObserved
            ? "partial"
            : "unknown"
          : "blocked";
    const finishTargetNotObserved = (
      snap: MinecraftObservationSnapshot,
      causeDetail: string,
      removalObserved = false
    ) => {
      if (removalObserved) {
        return finish(
          "completed",
          null,
          `entity ${request.entityId} was no longer tracked after ${hitsConfirmed} confirmed hit(s)`,
          true,
          snap
        );
      }
      if (hitsConfirmed > 0) {
        return finish(
          "partial",
          "target_no_longer_observed",
          `entity ${request.entityId} is no longer observed after ${hitsConfirmed} confirmed hit(s) (${causeDetail}); cause unattributed`,
          false,
          snap
        );
      }
      if (swings > 0) {
        return finish(
          "unknown",
          "target_no_longer_observed",
          `entity ${request.entityId} is no longer observed after ${swings} unverified swing(s) (${causeDetail}); cause unattributed`,
          false,
          snap
        );
      }
      return finish(
        "blocked",
        "target_lost",
        `entity ${request.entityId} is no longer observed before any swing (${causeDetail})`,
        false,
        snap
      );
    };

    const deadline = clock() + maxDurationMs;
    let approachAttempts = 0;
    let lastPosition = initialEntity.position;
    let occlusionPolls = 0;
    let graceEnds = 0;

    function nextTravelStep(kind: "approach" | "reposition", position: MinecraftCapabilityVec3): MinecraftTravelRequest {
      approachAttempts += 1;
      return {
        delegationId: `${delegationId}:${kind}-${approachAttempts}`,
        target: {
          kind: "cell",
          position: { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) },
        },
        arrival: kind === "reposition"
          ? { kind: "near", radius: 1.5, metric: "3d" }
          : { kind: "near", radius: ENGAGE_APPROACH_RADIUS, metric: "horizontal" },
        allowedModes: ["walk", "step", "drop", "jump"],
        targetSource: { kind: "agent", ref: delegationId, revision: "1" },
        budget: {
          maxWallTimeMs: Math.min(2_500, Math.max(500, deadline - clock())),
          maxSearchNodes: 1_200,
          maxSearchEdges: 6_400,
        },
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      };
    }

    async function raiseOffHandGuard(
      snapshot: MinecraftObservationSnapshot,
      targetPos: MinecraftCapabilityVec3,
      skipLook = false
    ) {
      const { actions: bodyActions } = deps.body;
      if (bodyActions.shieldGuard === undefined || bodyActions.blocking === true ||
        dispatchBlocker(context, request.signal, deadline, actions.length > 0) !== null) return;
      const signal = request.signal === undefined ? {} : { signal: request.signal };
      const feet = feetOf(snapshot);
      if (!skipLook && feet !== null) {
        const yaw = yawToward(feet, targetPos);
        const currentYaw = numberValue(snapshot, "self.yaw");
        if (currentYaw === null || Math.abs(normalizeYaw(yaw - currentYaw)) > SHIELD_GUARD_AIM_TOLERANCE_RAD) {
          const look = await bodyActions.look({
            yaw,
            pitch: Math.atan2(targetPos.y - feet.y, Math.hypot(targetPos.x - feet.x, targetPos.z - feet.z)),
            timeoutMs: Math.max(1, Math.min(1_000, Math.floor(deadline - clock()))),
            ...signal,
          });
          actions.push(actionRef(look));
          if (look.status !== "completed" || dispatchBlocker(context, request.signal, deadline, true) !== null) return;
        }
      }
      const guard = await bodyActions.shieldGuard({
        state: "raise",
        hand: "off-hand",
        // Restrict the primitive's equipment fallback to the equipped slot.
        inventorySlot: 45,
        maxDurationMs: Math.min(120_000, Math.max(1_000, Math.ceil(deadline - clock()) + 1_000)),
        ...signal,
      });
      actions.push(actionRef(guard));
      if (guard.status === "completed") shieldRaises += 1;
      if (guard.status === "completed" || deps.body.actions.blocking === true) guardRaisedByEngagement = true;
    }

    async function reacquire(snapshot: MinecraftObservationSnapshot, cause: string) {
      const stopIfInterruptedOrRemoved = () => {
        const blocker = dispatchBlocker(context, request.signal, deadline, actions.length > 0);
        if (blocker !== null) {
          return finish(blocker.status, blocker.stopReason, "engagement interrupted during target reacquisition", false, snapshot);
        }
        const health = healthOf(snapshot);
        if (minHealth !== undefined && health !== null && health <= minHealth) {
          return finish(
            unfinishedStatus(entityById(snapshot, request.entityId)?.position != null),
            "min_health_reached",
            `stopped at health ${health} during target reacquisition`,
            false,
            snapshot
          );
        }
        if (hitsConfirmed > 0 && snapshot.checkedEntityTracked === false) {
          return finishTargetNotObserved(snapshot, cause, true);
        }
        return null;
      };
      const interrupted = stopIfInterruptedOrRemoved();
      if (interrupted !== null) return interrupted;
      const occludedTarget = cause === "occluded" ? entityById(snapshot, request.entityId) : null;
      if (
        occludedTarget?.position != null && deps.navigation !== undefined &&
        approachAttempts < MAX_ENGAGE_APPROACH_ATTEMPTS && clock() < deadline
      ) {
        if (expectedName !== undefined && !entityMatchesName(occludedTarget, expectedName)) {
          return finish(unfinishedStatus(true), "target_mismatch", `entity ${request.entityId} changed identity`, false, snapshot);
        }
        lastPosition = occludedTarget.position;
        const travel = await deps.navigation.travelTo(nextTravelStep("reposition", lastPosition));
        snapshot = captureTargetSnapshot();
        if (travel.status === "CANCELLED") {
          return finish("cancelled", travel.stopReason ?? "aborted", "engagement cancelled while repositioning", false, snapshot);
        }
        const afterTravel = stopIfInterruptedOrRemoved();
        if (afterTravel !== null) return afterTravel;
        const found = entityById(snapshot, request.entityId);
        const progressed = travel.status === "ARRIVED" || travel.status === "PARTIAL";
        if (!progressed) diagnostics.push(`reposition failed: ${travel.stopReason ?? travel.status}`);
        if (found?.position != null) {
          if (progressed) {
            lastPosition = found.position;
            return null;
          }
          return finish(unfinishedStatus(true), "occluded",
            `could not reposition for a clear strike on entity ${request.entityId}: ${rewriteNavEditAuthorizationHint(travel.summary, "entity.engage")}`,
            false, snapshot);
        }
      }
      if (occlusionPolls === 0) graceEnds = Math.min(deadline, clock() + 1_200);
      while (occlusionPolls < 3 && clock() < graceEnds) {
        const feet = feetOf(snapshot);
        if (occlusionPolls === 0 && feet !== null) {
          const look = await deps.body.actions.look({
            yaw: yawToward(feet, lastPosition),
            pitch: Math.atan2(lastPosition.y - feet.y, Math.hypot(lastPosition.x - feet.x, lastPosition.z - feet.z)),
            timeoutMs: Math.max(1, Math.floor(graceEnds - clock())),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          });
          actions.push(actionRef(look));
          if (look.status !== "completed") {
            const mapped = mapActionReceiptStatus(look);
            return finish(mapped.status, mapped.stopReason, look.summary, false, snapshot);
          }
        }
        occlusionPolls += 1;
        if (useOffHandShield) await raiseOffHandGuard(snapshot, lastPosition, occlusionPolls === 1);
        if (!await sleep(Math.min(400, Math.max(0, graceEnds - clock())), request.signal)) {
          return finish("cancelled", "aborted", "engagement cancelled during target reacquisition", false, snapshot);
        }
        snapshot = captureTargetSnapshot();
        const afterWait = stopIfInterruptedOrRemoved();
        if (afterWait !== null) return afterWait;
        const found = entityById(snapshot, request.entityId);
        if (found?.position != null) {
          if (expectedName !== undefined && !entityMatchesName(found, expectedName)) {
            return finish(unfinishedStatus(true), "target_mismatch", `entity ${request.entityId} changed identity`, false, snapshot);
          }
          lastPosition = found.position;
          return null;
        }
      }
      if (cause === "occluded" && entityById(snapshot, request.entityId)?.position != null) {
        return finish(unfinishedStatus(true), "occluded", `entity ${request.entityId} remains observed with its melee line of sight blocked`, false, snapshot);
      }
      return finishTargetNotObserved(snapshot, cause);
    }

    while (swings < maxSwings && clock() < deadline) {
      const blocker = dispatchBlocker(
        context,
        request.signal,
        deadline,
        actions.length > 0
      );
      if (blocker !== null) {
        const snap = captureTargetSnapshot();
        return finish(
          blocker.status,
          blocker.stopReason,
          `engageEntity stopped (${blocker.stopReason}) after ${hitsConfirmed} confirmed hit(s)`,
          false,
          snap
        );
      }

      const current = captureTargetSnapshot();
      const currentHealth = healthOf(current);
      if (
        minHealth !== undefined &&
        currentHealth !== null &&
        currentHealth <= minHealth
      ) {
        return finish(
          unfinishedStatus(entityById(current, request.entityId)?.position != null),
          "min_health_reached",
          `stopped at health ${currentHealth} (<= minHealth ${minHealth}) after ${hitsConfirmed} hit(s)`,
          false,
          current
        );
      }

      const target = entityById(current, request.entityId);
      if (target === null || target.position === null) {
        const stopped = await reacquire(current, "absent from observation snapshot");
        if (stopped !== null) return stopped;
        continue;
      }
      if (expectedName !== undefined && !entityMatchesName(target, expectedName)) {
        return finish(
          unfinishedStatus(true),
          "target_mismatch",
          `entity ${request.entityId} changed identity to ${target.name ?? "unknown"}`,
          false,
          current
        );
      }

      const feet = feetOf(current);
      if (feet === null) {
        return finish(
          unfinishedStatus(false),
          "position_unreadable",
          "cannot measure distance to target because player position is unreadable",
          false,
          current
        );
      }
      lastPosition = target.position;
      const dist = distance(feet, target.position);
      if (dist > MELEE_ENGAGE_REACH) {
        const dy = target.position.y - feet.y;
        const horizontal = Math.hypot(target.position.x - feet.x, target.position.z - feet.z);
        if (horizontal <= ENGAGE_APPROACH_RADIUS && Math.abs(dy) > ENGAGE_APPROACH_RADIUS) {
          return finish(unfinishedStatus(true), "out_of_reach",
            `Target ${request.entityId} is ${dy > 0 ? "above" : "below"} melee reach ` +
            `(dy=${dy.toFixed(1)}m, horiz=${horizontal.toFixed(1)}m, 3d=${dist.toFixed(1)}m > ${MELEE_ENGAGE_REACH}m)`,
            false, current);
        }
        if (deps.navigation === undefined) {
          return finish(
            unfinishedStatus(true),
            "out_of_reach",
            `entity ${request.entityId} is ${dist.toFixed(1)}m away (> ${MELEE_ENGAGE_REACH}m melee reach) and navigation is unavailable`,
            false,
            current
          );
        }
        if (approachAttempts >= MAX_ENGAGE_APPROACH_ATTEMPTS) {
          return finish(
            unfinishedStatus(true),
            "out_of_reach",
            `entity ${request.entityId} remained ${dist.toFixed(1)}m away after ${approachAttempts} approach step(s)`,
            false,
            current
          );
        }
        if (useOffHandShield) {
          await raiseOffHandGuard(current, target.position);
          if (dispatchBlocker(context, request.signal, deadline, actions.length > 0) !== null) continue;
        }
        const navResult = await deps.navigation.travelTo(nextTravelStep("approach", target.position));
        if (navResult.status === "CANCELLED") {
          const afterCancel = captureTargetSnapshot();
          return finish(
            "cancelled",
            navResult.stopReason ?? "aborted",
            "engageEntity was cancelled while closing distance",
            false,
            afterCancel
          );
        }
        const postNav = captureTargetSnapshot();
        const postTarget = entityById(postNav, request.entityId);
        const postFeet = feetOf(postNav);
        if (postTarget === null || postTarget.position === null) {
          const stopped = await reacquire(postNav, "absent after approaching");
          if (stopped !== null) return stopped;
          continue;
        }
        const postDist =
          postFeet === null
            ? Number.POSITIVE_INFINITY
            : distance(postFeet, postTarget.position);
        if (
          postDist > MELEE_ENGAGE_REACH &&
          navResult.status !== "ARRIVED" &&
          navResult.status !== "PARTIAL"
        ) {
          const mappedNavStatus = mapNavigationStatus(navResult.status);
          diagnostics.push(`approach failed: ${navResult.stopReason ?? navResult.status}`);
          return finish(
            hitsConfirmed > 0
              ? "partial"
              : swings > 0
                ? "unknown"
                : mappedNavStatus,
            navResult.stopReason ?? "navigation_blocked",
            `could not close to melee range (${postDist.toFixed(1)}m away): ${rewriteNavEditAuthorizationHint(navResult.summary, "entity.engage")}`,
            false,
            postNav
          );
        }
        // Recheck health, scope and target identity on the next observation before swinging.
        lastPosition = postTarget.position;
        continue;
      }

      const swingStartedAt = clock();
      const currentHeld = heldItemOf(current);
      const hitReceipt = await deps.body.actions.hitEntity({
        entityId: request.entityId,
        ...(expectedName === undefined ? {} : { expectedName }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      const attackEffect = Array.isArray(hitReceipt.observedEffects)
        ? hitReceipt.observedEffects.find((effect) => effect.kind === "entity.attack")
        : undefined;
      const attackAt = typeof attackEffect?.observedAt === "number" && Number.isFinite(attackEffect.observedAt)
        ? attackEffect.observedAt
        : swingStartedAt;
      actions.push(actionRef(hitReceipt));
      const invoked = hitReceipt.sdkOutcome !== "not_invoked";
      if (invoked) {
        swings += 1;
        occlusionPolls = 0;
        if (currentHeld.known) lastStrikeHeld = { known: true, name: currentHeld.item?.name ?? null };
      }
      const captureAfterStrike = () => {
        const snapshot = captureTargetSnapshot();
        if (invoked && !currentHeld.known) {
          const postHeld = heldItemOf(snapshot);
          if (postHeld.known) lastStrikeHeld = { known: true, name: postHeld.item?.name ?? null };
        }
        return snapshot;
      };

      if (hitReceipt.status === "cancelled") {
        const afterCancel = captureAfterStrike();
        return finish(
          "cancelled",
          hitReceipt.stopReason ?? "aborted",
          "engageEntity was cancelled during a strike",
          false,
          afterCancel
        );
      }
      if (hitReceipt.status === "completed") {
        hitsConfirmed += 1;
      } else if (
        hitReceipt.stopReason === "entity_gone" ||
        hitReceipt.stopReason === "target_not_observed" ||
        hitReceipt.stopReason === "occluded"
      ) {
        const afterGone = captureAfterStrike();
        if (hitsConfirmed > 0 && hitReceipt.stopReason === "entity_gone") {
          return finishTargetNotObserved(afterGone, "entity_gone", true);
        }
        const stopped = await reacquire(afterGone, hitReceipt.stopReason);
        if (stopped !== null) return stopped;
        continue;
      } else if (
        hitReceipt.status === "unknown" &&
        hitReceipt.sdkOutcome === "returned"
      ) {
        // Mineflayer cannot always observe mob HP changes on non-lethal hits;
        // continue the bounded engagement loop without fabricating a confirmed hit.
        diagnostics.push(
          `swing ${swings}: ${hitReceipt.stopReason ?? "damage_not_observable"}`
        );
      } else {
        return finish(
          hitsConfirmed > 0
            ? "partial"
            : swings > 0
              ? "unknown"
              : mapActionReceiptStatus(hitReceipt).status,
          hitReceipt.stopReason ?? "hit_failed",
          `strike stopped (${hitReceipt.stopReason ?? hitReceipt.status}): ${hitReceipt.summary}`,
          false,
          captureAfterStrike()
        );
      }

      const postHit = captureAfterStrike();
      const removalObserved = hitsConfirmed > 0 && hitReceipt.observedEffects.some(
        (effect) =>
          effect.kind === "entity.present" &&
          effect.target === `entity:${request.entityId}` &&
          effect.observed === null
      );
      if (removalObserved) return finishTargetNotObserved(postHit, "absent after strike", true);
      const postHitTarget = entityById(postHit, request.entityId);
      if (postHitTarget?.position == null) {
        const stopped = await reacquire(postHit, "absent after strike");
        if (stopped !== null) return stopped;
      }

      if (swings < maxSwings && clock() < deadline) {
        const activeItemName =
          heldItemOf(postHit).item?.name ?? request.tool?.item ?? heldItemOf(before).item?.name ?? null;
        const remainingCooldownMs = Math.max(
          0,
          meleeSwingCooldownMsFor(activeItemName) - Math.max(0, clock() - attackAt)
        );
        const waitMs = Math.min(
          remainingCooldownMs,
          Math.max(0, deadline - clock())
        );
        if (waitMs > 0) {
          const guardStartedAt = clock();
          if (useOffHandShield && waitMs >= MIN_SHIELD_RECOVERY_GUARD_MS) {
            const guardSnapshot = postHitTarget?.position == null ? captureTargetSnapshot() : postHit;
            await raiseOffHandGuard(guardSnapshot, entityById(guardSnapshot, request.entityId)?.position ?? lastPosition);
          }
          const postGuardWaitMs = Math.min(
            Math.max(0, waitMs - Math.max(0, clock() - guardStartedAt)),
            Math.max(0, deadline - clock())
          );
          const slept = postGuardWaitMs === 0 || await sleep(postGuardWaitMs, request.signal);
          if (!slept || request.signal?.aborted === true) {
            const afterAbort = captureTargetSnapshot();
            return finish(
              "cancelled",
              "aborted",
              `engageEntity was cancelled during swing cooldown after ${swings} swing(s) (${hitsConfirmed} confirmed hit(s))`,
              false,
              afterAbort
            );
          }
        }
      }
    }

    const after = captureTargetSnapshot();
    if (request.signal?.aborted === true) {
      return finish(
        "cancelled",
        "aborted",
        `engageEntity was cancelled after ${swings} swing(s) (${hitsConfirmed} confirmed hit(s))`,
        false,
        after
      );
    }
    const finalRemovalObserved =
      hitsConfirmed > 0 && after.checkedEntityTracked === false && capabilityScopeCurrent(context);
    if (finalRemovalObserved || entityById(after, request.entityId)?.position == null) {
      return finishTargetNotObserved(after, "absent at engagement end", finalRemovalObserved);
    }
    const stopReason = swings >= maxSwings ? "max_swings_reached" : "timeout";
    return finish(
      unfinishedStatus(true),
      stopReason,
      `engaged entity ${request.entityId} (${hitsConfirmed}/${swings} hits confirmed; stopped: ${stopReason})`,
      false,
      after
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
