/**
 * B10 bounded observation facts.
 *
 * Drops, vehicle state and supply arithmetic are facts from one capture or one
 * inventory read. A remembered drop is never current existence; seeing a drop
 * is not a pickup; unknown inventory arithmetic is not zero.
 */

import type {
  MinecraftCapabilityVec3,
  MinecraftDropFact,
  MinecraftDropFactsResult,
  MinecraftReadDropsRequest,
  MinecraftSupplyFactsResult,
  MinecraftVehicleResult,
} from "./types.ts";
import {
  boundedNumber,
  capabilityResultBase,
  createCapabilityContext,
  nonEmptyString,
} from "./common.ts";
import type { MinecraftCapabilityDependencies } from "./types.ts";
import {
  entityViews,
  feetOf,
  inventoryCounts,
  isLavaBlock,
  isPassableBlock,
  onGroundOf,
  vehicleOf,
} from "./observe.ts";

const DEFAULT_DROP_DISTANCE = 16;
const MAX_DROP_DISTANCE = 64;

export function readDropFacts(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftReadDropsRequest = {}
): MinecraftDropFactsResult {
  const maxDistance = boundedNumber(
    request.maxDistance,
    "maxDistance",
    1,
    MAX_DROP_DISTANCE,
    DEFAULT_DROP_DISTANCE
  );
  const wanted =
    request.item === undefined ? null : nonEmptyString(request.item, "item");
  const snapshot = deps.body.captureSnapshot();
  const entities = entityViews(snapshot);
  const drops: MinecraftDropFact[] = [];
  let unidentifiedEntities = 0;
  let unmeasuredDrop = false;
  for (const entity of entities) {
    if (entity.item === null) {
      unidentifiedEntities += 1;
      continue;
    }
    if (entity.distance === null) {
      unmeasuredDrop = true;
      continue;
    }
    if (entity.distance > maxDistance) continue;
    if (wanted !== null && entity.item.name !== wanted) continue;
    drops.push(
      Object.freeze({
        entityId: entity.entityId,
        item: entity.item.name,
        count: entity.item.count,
        position: entity.position,
        distance: entity.distance,
        observedAt: entity.observedAt,
        captureId: snapshot.captureId,
      })
    );
  }
  return Object.freeze({
    capturedAt: snapshot.capturedAt,
    captureId: snapshot.captureId,
    dimension: snapshot.dimension,
    sourceEpoch: snapshot.sourceEpoch,
    drops: Object.freeze(drops),
    complete:
      snapshot.onlineState === "online" &&
      snapshot.completeness === "complete" &&
      !snapshot.scope.truncated &&
      !unmeasuredDrop &&
      unidentifiedEntities === 0,
    unidentifiedEntities,
  });
}

export function readSupplyFacts(
  deps: MinecraftCapabilityDependencies,
  request: { readonly needs: readonly { readonly item: string; readonly count: number }[] }
): MinecraftSupplyFactsResult {
  if (!Array.isArray(request.needs) || request.needs.length < 1 || request.needs.length > 64) {
    throw new TypeError("needs must contain between 1 and 64 item requirements");
  }
  const snapshot = deps.body.captureSnapshot();
  const counts = inventoryCounts(snapshot);
  const facts = request.needs.map((need) => {
    const item = nonEmptyString(need.item, "needs[].item");
    if (!Number.isInteger(need.count) || need.count < 0) {
      throw new TypeError("needs[].count must be a non-negative integer");
    }
    const have = counts === null ? null : (counts.get(item) ?? 0);
    return Object.freeze({
      item,
      have,
      required: need.count,
      shortfall: have === null ? null : Math.max(0, need.count - have),
    });
  });
  return Object.freeze({
    capturedAt: snapshot.capturedAt,
    captureId: snapshot.captureId,
    inventoryKnown: counts !== null,
    facts: Object.freeze(facts),
  });
}

function hullFacts(
  deps: MinecraftCapabilityDependencies,
  position: MinecraftCapabilityVec3
): { readonly cells: number; readonly blocked: number; readonly unknown: number; readonly clear: boolean | null } {
  const baseX = Math.floor(position.x);
  const baseY = Math.floor(position.y);
  const baseZ = Math.floor(position.z);
  const cells = [];
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dz = -1; dz <= 1; dz += 1) {
      for (const dy of [0, 1]) {
        cells.push({ x: baseX + dx, y: baseY + dy, z: baseZ + dz });
      }
    }
  }
  const facts = deps.body.readBlocks(cells).facts;
  let blocked = 0;
  let unknown = 0;
  for (const fact of facts) {
    if (fact.status !== "observed") unknown += 1;
    else if (isLavaBlock(fact) || !isPassableBlock(fact)) blocked += 1;
  }
  return Object.freeze({
    cells: facts.length,
    blocked,
    unknown,
    clear: unknown === 0 ? blocked === 0 : null,
  });
}

export function readVehicleFacts(deps: MinecraftCapabilityDependencies): MinecraftVehicleResult {
  const context = createCapabilityContext(deps.body, deps);
  const snapshot = deps.body.captureSnapshot();
  const view = vehicleOf(snapshot);
  return Object.freeze({
    ...capabilityResultBase(context, {
      status: view.known ? "completed" : "unknown",
      stopReason: view.known ? null : "vehicle_state_unknown",
      summary: view.known
        ? view.riding
          ? `riding vehicle ${view.vehicle?.entityId ?? "unknown"}`
          : "the body is not riding a vehicle"
        : "the transport does not expose a readable vehicle state",
      beforeCaptureId: snapshot.captureId,
      afterCaptureId: snapshot.captureId,
      actions: [],
    }),
    riding: view.riding,
    vehicle: view.vehicle,
    position: feetOf(snapshot),
    onGround: onGroundOf(snapshot),
    hull:
      view.riding && view.vehicle?.position !== null && view.vehicle?.position !== undefined
        ? hullFacts(deps, view.vehicle.position)
        : null,
  });
}
