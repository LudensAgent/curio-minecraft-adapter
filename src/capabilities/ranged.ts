import type { MinecraftActionResult } from "../actions/types.ts";
import type { MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import { finiteNumber, isRecord } from "../actions/targets.ts";
import {
  actionRef,
  boundedInteger,
  boundedNumber,
  capabilityResultBase,
  capabilityScopeCurrent,
  createCapabilityContext,
  dispatchBlocker,
  distance,
  finiteVec3,
  mapActionReceiptStatus,
  nonEmptyString,
  sleep,
} from "./common.ts";
import { entityById, feetOf, healthOf, heldItemOf, inventoryCounts, inventorySlotOf, jsonValue } from "./observe.ts";
import type {
  MinecraftCapabilityDependencies,
  MinecraftCapabilityStatus,
  MinecraftCapabilityVec3,
  MinecraftShootEntityRequest,
  MinecraftShootEntityResult,
} from "./types.ts";

const ARROWS = ["arrow", "spectral_arrow", "tipped_arrow"];
const DEFAULT_SHOOT_RANGE = 64;
const LONG_RANGE_SHOOT_RANGE = 96;
const LONG_RANGE_SHOOT_TARGETS: ReadonlySet<string> = new Set([
  "ender_dragon",
  "end_crystal",
  "ender_crystal",
  "wither",
]);
const DEFAULT_SHOOT_HEIGHT: Readonly<Record<string, number>> = {
  ghast: 4,
  end_crystal: 2,
  ender_crystal: 2,
  ender_dragon: 8,
};
const PROJECTILES = {
  bow: { speed: 3, gravity: 0.05, chargeMs: 1_050 },
  crossbow: { speed: 3.15, gravity: 0.05, chargeMs: 1_300 },
  snowball: { speed: 1.5, gravity: 0.03, chargeMs: 0 },
  egg: { speed: 1.5, gravity: 0.03, chargeMs: 0 },
};

function solveAim(
  origin: MinecraftCapabilityVec3,
  center: MinecraftCapabilityVec3,
  velocity: MinecraftCapabilityVec3 | null,
  delayTicks: number,
  speed: number,
  gravity: number,
) {
  const drag = 0.99;
  const velocityMagnitude = velocity === null ? 0 : Math.hypot(velocity.x, velocity.y, velocity.z);
  const intercept = (ticks: number) => {
    const whole = Math.floor(ticks);
    const fraction = ticks - whole;
    // Each tick advances by the current velocity before applying drag and gravity.
    const travel = (1 - drag ** whole) / (1 - drag) + fraction * drag ** whole;
    const drop = gravity * (ticks - travel) / (1 - drag);
    const leadTicks = velocityMagnitude === 0 ? 0 : Math.min(delayTicks + ticks, 48 / velocityMagnitude);
    const x = center.x - origin.x + (velocity?.x ?? 0) * leadTicks;
    const y = center.y - origin.y + (velocity?.y ?? 0) * leadTicks + drop;
    const z = center.z - origin.z + (velocity?.z ?? 0) * leadTicks;
    return { x, y, z, gap: Math.hypot(x, y, z) - speed * travel };
  };
  // Find the first intercept so a reachable target uses the shorter flight.
  for (let tick = 0.25; tick <= 120; tick += 0.25) {
    if (intercept(tick).gap > 0) continue;
    let low = tick - 0.25;
    let high = tick;
    for (let step = 0; step < 12; step += 1) {
      const middle = (low + high) / 2;
      if (intercept(middle).gap > 0) low = middle;
      else high = middle;
    }
    const { x, y, z } = intercept(high);
    return { yaw: Math.atan2(-x, -z), pitch: Math.atan2(y, Math.hypot(x, z)), flightMs: Math.ceil(high * 50) };
  }
  return null;
}

export async function shootEntity(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftShootEntityRequest,
): Promise<MinecraftShootEntityResult> {
  const { body } = deps;
  const context = createCapabilityContext(body, deps);
  const actions: ReturnType<typeof actionRef>[] = [];
  const diagnostics: string[] = [];
  let before: MinecraftObservationSnapshot | null = null;
  let current: MinecraftObservationSnapshot | null = null;
  let shotsFired = 0;
  let ammoBefore: number | null = null;
  let ammoNow: number | null = null;
  let targetRemoved = false;
  let lastTargetName: string | null = null;
  let lastTargetUuid: string | null = null;
  let lastTargetPosition: MinecraftCapabilityVec3 | null = null;

  const finish = (
    status: MinecraftCapabilityStatus,
    stopReason: string,
    detail?: string
  ): MinecraftShootEntityResult => {
    const measured = current !== null && current.onlineState === "online" &&
      capabilityScopeCurrent(context) ? current : null;
    const feet = measured === null ? null : feetOf(measured);
    const target = measured === null || targetRemoved ? null : entityById(measured, request.entityId)?.position;
    const summary = detail === undefined
      ? `entity.shoot stopped (${stopReason}) after ${shotsFired} confirmed discharge(s)`
      : `entity.shoot stopped (${stopReason}: ${detail}) after ${shotsFired} confirmed discharge(s)`;
    return Object.freeze({
      ...capabilityResultBase(context, {
        status, stopReason, summary, actions, diagnostics,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: measured?.captureId ?? null,
      }),
      entityId: request.entityId,
      shotsFired,
      ammoConsumed: measured === null || ammoBefore === null || ammoNow === null
        ? null : Math.max(0, ammoBefore - ammoNow),
      targetRemoved,
      finalDistance: feet !== null && target != null ? Math.round(distance(feet, target) * 100) / 100 : null,
      finalHealth: measured === null ? null : healthOf(measured),
    });
  };

  let options;
  try {
    nonEmptyString(request.delegationId, "delegationId");
    if (!Number.isSafeInteger(request.entityId) || request.entityId < 0) {
      throw new TypeError("entityId must be a non-negative integer");
    }
    const item = nonEmptyString(request.weapon?.item, "weapon.item").replace(/^minecraft:/, "");
    if (item !== "bow" && item !== "crossbow" && item !== "snowball" && item !== "egg") {
      throw new TypeError("weapon.item must be bow, crossbow, snowball or egg");
    }
    if (request.requireLineOfSight !== undefined && typeof request.requireLineOfSight !== "boolean") {
      throw new TypeError("requireLineOfSight must be a boolean");
    }
    options = {
      item,
      projectile: PROJECTILES[item],
      inventorySlot: request.weapon.inventorySlot === undefined ? undefined
        : boundedInteger(request.weapon.inventorySlot, "weapon.inventorySlot", 0, 45, 0),
      expectedName: request.expectedName === undefined ? undefined
        : nonEmptyString(request.expectedName, "expectedName").trim().toLowerCase().replace(/^minecraft:/, ""),
      maxShots: boundedInteger(request.maxShots, "maxShots", 1, 8, 3),
      maxDurationMs: boundedInteger(request.maxDurationMs, "maxDurationMs", 1_000, 15_000, 10_000),
      chargeMs: boundedInteger(request.chargeMs, "chargeMs", 200, 1_500, PROJECTILES[item].chargeMs),
      minHealth: request.minHealth === undefined ? undefined : boundedNumber(request.minHealth, "minHealth", 0, 19, 0),
      requireLineOfSight: request.requireLineOfSight ?? true,
    };
  } catch (error) {
    diagnostics.push(String(error));
    return finish("rejected", "invalid_input");
  }

  const { item, projectile, inventorySlot, expectedName, maxShots, maxDurationMs, chargeMs, minHealth, requireLineOfSight } = options;
  const draw = Math.min(1, Math.floor(chargeMs / 50) / 20);
  const shotSpeed = projectile.speed * (item === "bow" ? (draw * draw + 2 * draw) / 3 : 1);
  // Shared aim math for the pre-shot look and the pre-release re-aim, so both
  // paths use the same center, two-frame velocity sample and ballistic solve.
  const aimTarget = (
    from: MinecraftObservationSnapshot,
    prior: { position: MinecraftCapabilityVec3; at: number },
    delayTicks: number,
  ): { aim: ReturnType<typeof solveAim>; position: MinecraftCapabilityVec3; at: number } | null => {
    const liveTarget = entityById(from, request.entityId);
    if (liveTarget?.position == null) return null;
    const feet = feetOf(from);
    if (feet === null) return null;
    const eye = finiteVec3(jsonValue(from, "self.eye_position", "minecraft.vec3.v1")) ??
      { ...feet, y: feet.y + 1.62 };
    const origin = { ...eye, y: eye.y - 0.1 };
    const height = from.shotTarget?.height;
    const normalizedName = liveTarget.name?.toLowerCase().replace(/^minecraft:/, "") ?? "";
    const fallbackHeight = DEFAULT_SHOOT_HEIGHT[normalizedName] ?? 1.6;
    const center = { ...liveTarget.position, y: liveTarget.position.y + (height !== undefined && height > 0
      ? height : fallbackHeight) * 0.5 };
    const sampleTicks = (from.capturedAt - prior.at) / 50;
    const sampledVelocity = sampleTicks >= 1 && sampleTicks <= 30
      ? {
          x: (liveTarget.position.x - prior.position.x) / sampleTicks,
          y: (liveTarget.position.y - prior.position.y) / sampleTicks,
          z: (liveTarget.position.z - prior.position.z) / sampleTicks,
        } : null;
    const velocity = from.shotTarget?.velocity;
    const lead = velocity !== undefined && Math.hypot(velocity.x, velocity.y, velocity.z) > 0
      ? velocity : sampledVelocity;
    return {
      aim: solveAim(origin, center, lead, delayTicks, shotSpeed, projectile.gravity),
      position: liveTarget.position,
      at: from.capturedAt,
    };
  };
  const throwable = item === "snowball" || item === "egg";
  const ammo = throwable ? [item] : ARROWS;
  const deadline = context.startedAt + maxDurationMs;
  const remaining = () => Math.floor(deadline - context.now());
  const signal = request.signal;
  const blocked = (reason: string, detail?: string) => finish(shotsFired > 0 || (ammoBefore !== null && ammoNow !== null && ammoNow < ammoBefore)
    ? "partial" : "blocked", reason, detail);
  const interrupted = (effectUnconfirmed = false) => {
    const blocker = dispatchBlocker(context, signal, deadline, effectUnconfirmed);
    if (blocker === null) return null;
    return blocker.status === "blocked" ? blocked(blocker.stopReason)
      : finish(effectUnconfirmed ? "unknown" : blocker.status, blocker.stopReason);
  };
  const capture = () => {
    const snapshot = body.captureSnapshot({
      radius: 64,
      includeNotableBlocks: false,
      checkEntityTrackedId: request.entityId,
      shootTargetId: request.entityId,
    });
    current = snapshot;
    const counts = snapshot.onlineState === "online" ? inventoryCounts(snapshot) : null;
    ammoNow = counts === null ? null : ammo.reduce((count, name) => count + (counts.get(name) ?? 0), 0);
    return snapshot;
  };
  const actionFailed = (receipt: MinecraftActionResult) => {
    diagnostics.push(receipt.summary);
    const mapped = mapActionReceiptStatus(receipt);
    return finish(mapped.status === "rejected" && actions.length > 1 ? "partial" : mapped.status,
      mapped.stopReason ?? "action_failed");
  };
  const stopForSnapshot = (snapshot: MinecraftObservationSnapshot) => {
    const feet = feetOf(snapshot);
    if (snapshot.onlineState !== "online" || feet === null) return blocked("self_not_observed");
    if (snapshot.checkedEntityTracked === false) {
      if (shotsFired === 0) return blocked("target_not_observed");
      targetRemoved = true;
      // A destroyed crystal is retained by the game as a remembered entity
      // anchor until spatial memory is told it is gone. Cleanup never changes
      // the shoot result.
      if ((lastTargetName === "end_crystal" || lastTargetName === "ender_crystal") &&
          lastTargetPosition !== null) {
        const cleanup = deps.spatial?.markEndCrystalGone?.(
          snapshot.dimension,
          {
            x: Math.floor(lastTargetPosition.x),
            y: Math.floor(lastTargetPosition.y),
            z: Math.floor(lastTargetPosition.z),
          },
          snapshot.capturedAt
        );
        if (cleanup !== undefined) void cleanup.catch(() => {});
      } else {
        const mobCleanup = deps.spatial?.markTrackedMobGone?.(
          snapshot.dimension,
          {
            ...(lastTargetUuid === null ? {} : { uuid: lastTargetUuid }),
            entityId: String(request.entityId),
          },
          snapshot.capturedAt
        );
        if (mobCleanup !== undefined) void mobCleanup.catch(() => {});
      }
      return finish("completed", "target_removed");
    }
    const health = healthOf(snapshot);
    if (minHealth !== undefined && health !== null && health <= minHealth) return blocked("min_health_reached");
    if (snapshot.shotTarget?.outOfRange) return blocked("out_of_range");
    if (requireLineOfSight && snapshot.shotTarget?.occluded) {
      const blocker = snapshot.shotTarget.occludedBy;
      const detail = blocker === undefined
        ? undefined
        : `blocked by ${blocker.label} at (${blocker.position.x},${blocker.position.y},${blocker.position.z})`;
      if (detail !== undefined) diagnostics.push(detail);
      return blocked("line_of_sight_blocked", detail);
    }
    const entity = entityById(snapshot, request.entityId);
    if (entity?.position != null) {
      const normalizedTargetName = (entity.name ?? entity.type)?.toLowerCase().replace(/^minecraft:/, "");
      lastTargetName = normalizedTargetName ?? null;
      if (entity.uuid !== undefined) lastTargetUuid = entity.uuid;
      lastTargetPosition = { ...entity.position };
      if (expectedName !== undefined && normalizedTargetName !== expectedName) {
        return blocked("target_mismatch");
      }
      const maxRange = normalizedTargetName !== undefined && LONG_RANGE_SHOOT_TARGETS.has(normalizedTargetName)
        ? LONG_RANGE_SHOOT_RANGE
        : DEFAULT_SHOOT_RANGE;
      if (distance(feet, entity.position) > maxRange) return blocked("out_of_range");
    }
    return null;
  };

  const stop = interrupted();
  if (stop !== null) return stop;
  before = capture();
  ammoBefore = ammoNow;
  let snapshot = before;
  const preflight = stopForSnapshot(snapshot);
  if (preflight !== null) return preflight;
  const initialPosition = entityById(snapshot, request.entityId)?.position;
  if (initialPosition == null) return blocked("target_not_observed");
  const requestedSlot = inventorySlot === undefined ? null : inventorySlotOf(snapshot, inventorySlot);
  const counts = inventoryCounts(snapshot);
  if (counts === null || requestedSlot?.known === false) return blocked("inventory_unreadable");
  if (requestedSlot === null ? (counts.get(item) ?? 0) < 1 : requestedSlot.item?.name !== item) {
    return blocked("missing_weapon");
  }
  if (ammoBefore === null) return blocked("inventory_unreadable");
  if (!throwable && ammoBefore < 1) return blocked("missing_ammo");

  const actionOptions = (limit: number) => ({ signal, timeoutMs: Math.max(1, Math.min(limit, remaining())) });
  const heldStack = (value: MinecraftObservationSnapshot) => {
    const stack = jsonValue(value, "self.held_item", "minecraft.inventory_slot.v1");
    return isRecord(stack) ? stack : null;
  };
  const initiallyHeld = heldStack(snapshot);
  if (initiallyHeld?.name !== item || (inventorySlot !== undefined && initiallyHeld.slot !== inventorySlot)) {
    const beforeEquip = interrupted();
    if (beforeEquip !== null) return beforeEquip;
    const receipt = await body.actions.equip({ item, inventorySlot, destination: "hand", ...actionOptions(5_000) });
    actions.push(actionRef(receipt));
    snapshot = capture();
    if (receipt.status !== "completed") return interrupted(!receipt.effectsKnown) ?? actionFailed(receipt);
  }

  let previous = { position: initialPosition, at: before.capturedAt };
  while (true) {
    const halted = interrupted();
    if (halted !== null) return halted;
    const unavailable = stopForSnapshot(snapshot);
    if (unavailable !== null) return unavailable;
    let target = entityById(snapshot, request.entityId);
    if (target?.position == null) {
      for (let elapsed = 0; elapsed < 1_200 && remaining() > 0; elapsed += 100) {
        await sleep(Math.min(100, remaining()), signal);
        const lost = interrupted();
        if (lost !== null) return lost;
        snapshot = capture();
        const blockedDuringWait = stopForSnapshot(snapshot);
        if (blockedDuringWait !== null) return blockedDuringWait;
        target = entityById(snapshot, request.entityId);
        if (target?.position != null) break;
      }
      if (target?.position == null) return blocked("target_not_observed");
    }
    if (shotsFired >= maxShots) return finish("partial", "max_shots");
    if (heldItemOf(snapshot).item?.name !== item) return blocked(throwable && ammoNow === 0 ? "missing_ammo" : "weapon_not_held");

    if (item !== "crossbow" && (ammoNow === null || ammoNow < 1)) {
      return blocked(ammoNow === null ? "inventory_unreadable" : "missing_ammo");
    }
    if (item === "bow" && remaining() <= chargeMs) return blocked("timeout");

    const aimed = aimTarget(snapshot, previous, item === "bow" ? 1 + chargeMs / 50 : 1);
    if (aimed?.aim == null) return blocked("ballistic_unreachable");
    const aim = aimed.aim;
    previous = { position: aimed.position, at: aimed.at };

    const beforeAim = interrupted();
    if (beforeAim !== null) return beforeAim;
    if (item === "crossbow" && snapshot.heldCrossbow !== "arrow") {
      if (snapshot.heldCrossbow !== "uncharged") return blocked("crossbow_ammo_unverified");
      if (ammoNow === null || ammoNow < 1) return blocked(ammoNow === null ? "inventory_unreadable" : "missing_ammo");
      const offhand = inventorySlotOf(snapshot, 45);
      if (!offhand.known) return blocked("crossbow_ammo_unverified");
      if (offhand.item?.name === "firework_rocket") return blocked("unsupported_crossbow_ammo");
      if (remaining() <= chargeMs) return blocked("timeout");
      const load = await body.actions.useItemHold({ item, hand: "main", durationMs: chargeMs, ...actionOptions(35_000) });
      actions.push(actionRef(load));
      snapshot = capture();
      if (load.status !== "completed") return interrupted(!load.effectsKnown) ?? actionFailed(load);
      for (let poll = 0; snapshot.heldCrossbow === "uncharged" && poll < 5 && remaining() > 0; poll += 1) {
        await sleep(Math.min(50, remaining()), signal);
        if (interrupted() !== null) break;
        snapshot = capture();
      }
      const loadHalt = interrupted(snapshot.heldCrossbow !== "arrow");
      if (loadHalt !== null) return loadHalt;
      if (snapshot.heldCrossbow === "uncharged") return finish("unknown", "crossbow_charge_unconfirmed");
      if (snapshot.heldCrossbow !== "arrow") return blocked("crossbow_ammo_unverified");
      continue;
    }

    const look = await body.actions.look({ yaw: aim.yaw, pitch: aim.pitch, ...actionOptions(5_000) });
    actions.push(actionRef(look));
    snapshot = capture();
    const lookHalt = interrupted();
    if (lookHalt !== null) return lookHalt;
    if (look.status !== "completed") return actionFailed(look);
    const blockedBeforeShot = stopForSnapshot(snapshot);
    if (blockedBeforeShot !== null) return blockedBeforeShot;
    if (entityById(snapshot, request.entityId)?.position == null) continue;
    if (heldItemOf(snapshot).item?.name !== item) return blocked("weapon_not_held");
    if (item === "crossbow" && snapshot.heldCrossbow !== "arrow") return blocked("crossbow_ammo_unverified");
    if (item !== "crossbow" && (ammoNow === null || ammoNow < 1)) return blocked(ammoNow === null ? "inventory_unreadable" : "missing_ammo");
    if (item === "bow" && remaining() <= chargeMs) return blocked("timeout");

    const shotAmmo = ammoNow;
    const firingStack = heldStack(snapshot);
    const wear = finiteNumber(firingStack?.durabilityUsed);
    const receipt = item === "bow"
      ? await body.actions.useItemHold({
          item,
          hand: "main",
          durationMs: chargeMs,
          aimBeforeRelease: () => {
            if (!capabilityScopeCurrent(context) || snapshot.onlineState !== "online") return null;
            const fresh = body.captureSnapshot({
              radius: 64,
              includeNotableBlocks: false,
              checkEntityTrackedId: request.entityId,
              shootTargetId: request.entityId,
            });
            if (fresh.onlineState !== "online" || feetOf(fresh) === null) return null;
            if (entityById(fresh, request.entityId)?.position == null) return null;
            const updated = aimTarget(fresh, previous, 1);
            if (updated === null) return null;
            previous = { position: updated.position, at: updated.at };
            return updated.aim === null ? null : { yaw: updated.aim.yaw, pitch: updated.aim.pitch };
          },
          ...actionOptions(35_000),
        })
      : await body.actions.useItem({ item, target: { kind: "self" }, ...actionOptions(10_000) });
    actions.push(actionRef(receipt));
    snapshot = capture();
    const shotObserved = () => {
      if (!capabilityScopeCurrent(context) || snapshot.onlineState !== "online" || receipt.sdkOutcome === "not_invoked") return false;
      const held = heldStack(snapshot);
      const wearAfter = finiteNumber(held?.durabilityUsed);
      if (item === "crossbow") return snapshot.heldCrossbow === "uncharged";
      return (shotAmmo !== null && ammoNow !== null && ammoNow < shotAmmo) ||
        (item === "bow" && held?.name === item && wear !== null && wearAfter !== null && wearAfter > wear);
    };
    let observed = shotObserved();
    if (receipt.status === "completed" && !observed) {
      for (let poll = 0; poll < 5 && interrupted() === null; poll += 1) {
        await sleep(Math.min(50, remaining()), signal);
        snapshot = capture();
        observed = shotObserved();
        if (observed) break;
      }
    }
    if (observed) shotsFired += 1;
    const shotHalt = interrupted(!observed && receipt.sdkOutcome !== "not_invoked");
    if (shotHalt !== null) return shotHalt;
    if (!observed) {
      if (receipt.status !== "completed" && receipt.status !== "unknown") return actionFailed(receipt);
      diagnostics.push(receipt.summary);
      return finish("unknown", "shot_unconfirmed");
    }

    // Discharge evidence and subsequent loss from the tracking table are separate observations.
    if (snapshot.checkedEntityTracked !== false && receipt.status !== "completed" && receipt.status !== "unknown") {
      return actionFailed(receipt);
    }
    const flightEnds = context.now() + aim.flightMs;
    for (let wait = aim.flightMs; wait > 0 && snapshot.checkedEntityTracked !== false && remaining() > 0; wait -= 100) {
      const delay = Math.min(wait, 100, remaining(), flightEnds - context.now());
      if (delay <= 0) break;
      await sleep(delay, signal);
      const flightHalt = interrupted();
      if (flightHalt !== null) return flightHalt;
      snapshot = capture();
      if (snapshot.onlineState !== "online" || !capabilityScopeCurrent(context)) break;
      const duringFlight = stopForSnapshot(snapshot);
      if (duringFlight !== null) return duringFlight;
    }
  }
}
