/**
 * B10 pickup of one caller-identified drop.
 *
 * The drop must be currently observed with a known item identity. Land
 * approach delegates to B09; pickup completion requires both the entity
 * disappearing from current observation and a matching inventory increase.
 * Seeing a drop is not a pickup, and an unreadable inventory is not zero.
 */

import type { MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import type {
  MinecraftCapabilityStatus,
  MinecraftCapabilityVec3,
  MinecraftFishOnceRequest,
  MinecraftFishOnceResult,
  MinecraftHoldItemRequest,
  MinecraftHoldItemResult,
  MinecraftPickupRequest,
  MinecraftPickupResult,
} from "./types.ts";
import {
  actionIsUnknown,
  actionRef,
  mapActionReceiptStatus,
  mapNavigationStatus,
  assertBlockPosition,
  boundedInteger,
  capabilityResultBase,
  capabilityScopeCurrent,
  createCapabilityContext,
  dispatchBlocker,
  finiteVec3,
  nonEmptyString,
  sleep,
  yawToward,
} from "./common.ts";
import type { MinecraftCapabilityDependencies } from "./types.ts";
import {
  entityById,
  feetOf,
  heldItemOf,
  inventoryCounts,
  isWaterBlock,
  usableInventoryCapacityFor,
} from "./observe.ts";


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
      return finish("blocked", "drop_not_observed", "the drop entity is not observed in the current capture", {
        item: null, collected: null, pickupObserved: null,
        position: finiteVec3(entity?.position),
      }, before);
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
        `cannot pick up ${item}: player inventory (slots 9..44) is full (0 empty slots and no partial ${item} stack) — toss or store an unwanted stack first`,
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
      maxSearchNodes: 800,
      maxSearchEdges: 3_200,
    };
    const navigationResult = await navigation.travelTo({
      delegationId,
      target: {
        kind: "cell",
        position: dropCell,
      },
      // Minecraft item pickup checks a ~1-block 3D box around the player;
      // horizontal-only arrival can stop on a ledge above/below or outside
      // pickup reach. Require 3D proximity and allow step/drop/jump.
      arrival: { kind: "near", radius: 0.85, metric: "3d" },
      allowedModes: ["walk", "step", "drop", "jump"],
      budget: request.budget ?? defaultPickupBudget,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    for (const action of navigationResult.actions) actions.push(actionRef(action));
    if (navigationResult.status !== "ARRIVED") {
      const detailMatch = navigationResult.summary.match(/; detail=.+$/);
      const navDetail = detailMatch === null ? "" : detailMatch[0];
      return finish(
        mapNavigationStatus(navigationResult.status),
        navigationResult.stopReason,
        `pickup approach ${navigationResult.status}: ${navigationResult.stopReason} (drop ${item} at (${dropCell.x},${dropCell.y},${dropCell.z}))${navDetail}`,
        {
          item,
          collected: null,
          pickupObserved: null,
          position: finiteVec3(navigationResult.lastPosition),
        },
        deps.body.captureSnapshot()
      );
    }

    const deadline = context.now() + confirmMs;
    const postNavigation = dispatchBlocker(context, request.signal, undefined, true);
    if (postNavigation !== null) {
      return finish(postNavigation.status, postNavigation.stopReason, "pickup stopped after navigation: the delegation is no longer current", {
        item, collected: null, pickupObserved: null, position: feetOf(before),
      }, before);
    }
    let last = deps.body.captureSnapshot();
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
        `cannot pick up ${item}: player inventory (slots 9..44) is full (0 empty slots and no partial ${item} stack) — toss or store an unwanted stack first`,
        { item, collected: 0, pickupObserved: false, position: lastPositionVec },
        last
      );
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
      biteObserved: null,
      requestedWaitMs: fields.maxWaitMs,
      heldBefore: fields.heldBefore,
      heldAfter: fields.heldAfter,
    });
  }

  try {
    if (request.aim !== undefined) assertBlockPosition(request.aim, "aim");
    const maxWaitMs = boundedInteger(request.maxWaitMs, "maxWaitMs", 1000, 30_000, 10_000);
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
        const look = await deps.body.actions.look({
          yaw: yawToward(feet, {
            x: request.aim.x + 0.5,
            y: request.aim.y + 0.5,
            z: request.aim.z + 0.5,
          }),
          pitch: 0.35,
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
      return finish(blockedBeforeCast.status, blockedBeforeCast.stopReason, "fishing stopped before the hold dispatch", {
        usePerformed: false, heldBefore, heldAfter: heldBefore, maxWaitMs,
      }, before);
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
        { usePerformed: true, heldBefore, heldAfter, maxWaitMs },
        after
      );
    }
    return finish(mapped.status, mapped.stopReason, receipt.summary, {
      usePerformed: receipt.status === "completed",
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
