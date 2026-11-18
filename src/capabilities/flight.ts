/**
 * B10 elytra glide.
 *
 * The caller supplies the flight target, the hard duration and the rocket
 * authorization. Every rocket is one B05 `useItem` receipt; it is never hidden
 * inside a free-flying loop. ARRIVED is reported only after a measured landing
 * inside the requested tolerance; an airborne timeout stays unknown.
 */

import type { MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import type {
  MinecraftCapabilityStatus,
  MinecraftCapabilityVec3,
  MinecraftGlideRequest,
  MinecraftGlideResult,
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
  finiteVec3,
  horizontalDistance,
  sleep,
  yawToward,
} from "./common.ts";
import type { MinecraftCapabilityDependencies } from "./types.ts";
import {
  booleanValue,
  feetOf,
  healthOf,
  inventoryCounts,
  inventorySlotOf,
  numberValue,
  onGroundOf,
  velocityOf,
} from "./observe.ts";

const GLIDE_BLOCK_MS = 300;

export async function glide(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftGlideRequest
): Promise<MinecraftGlideResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];
  const diagnostics: string[] = [];
  let flightDistance: number | null = 0;
  let previousPosition: MinecraftCapabilityVec3 | null = null;

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      startPosition: MinecraftCapabilityVec3 | null;
      position: MinecraftCapabilityVec3 | null;
      landed: boolean;
      crashed: boolean;
      rocketsUsed: number;
      healthLost: number | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftGlideResult {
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
      target: finiteVec3(request.target),
      startPosition: fields.startPosition,
      position: fields.position,
      landed: fields.landed,
      crashed: fields.crashed,
      rocketsUsed: fields.rocketsUsed,
      distanceToTarget:
        fields.position === null ? null : horizontalDistance(fields.position, request.target),
      flightDistance,
      velocity: after === null ? null : velocityOf(after),
      pitch: after === null ? null : numberValue(after, "self.pitch"),
      healthLost: fields.healthLost,
    });
  }

  try {
    assertFiniteVec3(request.target, "target");
    const target = finiteVec3(request.target) as MinecraftCapabilityVec3;
    const arrivalRadius = boundedNumber(request.arrivalRadius, "arrivalRadius", 1, 16, 4);
    const maxDurationMs = boundedInteger(
      request.maxDurationMs,
      "maxDurationMs",
      1000,
      120_000,
      60_000
    );
    let allowRockets = false;
    let maxRockets = 0;
    if (request.rockets !== undefined) {
      if (typeof request.rockets.allow !== "boolean") {
        throw new TypeError("rockets.allow must be a boolean");
      }
      allowRockets = request.rockets.allow;
      maxRockets = boundedInteger(request.rockets.max, "rockets.max", 0, 64, 0);
    }
    before = deps.body.captureSnapshot();
    const start = feetOf(before);
    if (start === null) {
      return finish("blocked", "position_unreadable", "glide needs a measured start position", {
        startPosition: null, position: null, landed: false, crashed: false,
        rocketsUsed: 0, healthLost: null,
      }, before);
    }
    const startGround = onGroundOf(before);
    const torso = inventorySlotOf(before, 6);
    if (!torso.known) {
      return finish("blocked", "elytra_state_unknown", "the torso slot cannot be read; elytra state is not assumed", {
        startPosition: start, position: start, landed: startGround === true, crashed: false,
        rocketsUsed: 0, healthLost: null,
      }, before);
    }
    if (torso.item?.name !== "elytra") {
      return finish("blocked", "elytra_not_equipped", `the torso slot holds ${torso.item?.name ?? "nothing"}, not elytra`, {
        startPosition: start, position: start, landed: startGround === true, crashed: false,
        rocketsUsed: 0, healthLost: null,
      }, before);
    }
    const inventory = inventoryCounts(before);
    if (inventory === null && allowRockets && maxRockets > 0) {
      return finish("blocked", "inventory_unreadable", "rocket stock cannot be read; no rocket is used", {
        startPosition: start, position: start, landed: startGround === true, crashed: false,
        rocketsUsed: 0, healthLost: null,
      }, before);
    }
    const rocketsHave = inventory?.get("firework_rocket") ?? 0;
    if (allowRockets && maxRockets > 0 && rocketsHave <= 0) {
      return finish("blocked", "no_rockets", "rocket use was authorized but no firework rocket is in the inventory", {
        startPosition: start, position: start, landed: startGround === true, crashed: false,
        rocketsUsed: 0, healthLost: null,
      }, before);
    }
    if (request.signal?.aborted) {
      return finish("cancelled", "aborted", "glide was not started: the request was already aborted", {
        startPosition: start, position: start, landed: startGround === true, crashed: false,
        rocketsUsed: 0, healthLost: null,
      }, before);
    }

    const deadline = context.now() + maxDurationMs;
    const startHealth = healthOf(before);
    let last = before;
    let lastPosition: MinecraftCapabilityVec3 | null = start;
    let lastGround: boolean | null = onGroundOf(before);
    let lastHealth: number | null = startHealth;
    let rocketsUsed = 0;
    let crashed = false;
    let rocketFailure: string | null = null;
    let airborne = false;
    previousPosition = start;

    async function useRocket(): Promise<"used" | "failed" | "unknown" | "cancelled"> {
      const receipt = await deps.body.actions.useItem({
        item: "firework_rocket",
        target: { kind: "self" },
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      actions.push(actionRef(receipt));
      if (receipt.status === "cancelled") return "cancelled";
      if (actionIsUnknown(receipt)) return "unknown";
      const consumed = receipt.resourceChanges.find(
        (change) => change.item === "firework_rocket"
      );
      if (receipt.status !== "completed" || consumed === undefined || (consumed.delta ?? 0) >= 0) {
        diagnostics.push(
          `rocket use was not confirmed as a consumption: ${receipt.status}/${receipt.stopReason ?? "no_reason"}`
        );
        return "failed";
      }
      return "used";
    }

    // Takeoff: one bounded jump. Rockets may add height only when authorized.
    const blockedBeforeTakeoff = dispatchBlocker(context, request.signal, deadline, actions.length > 0);
    if (blockedBeforeTakeoff !== null) {
      return finish(blockedBeforeTakeoff.status, blockedBeforeTakeoff.stopReason, "glide stopped before takeoff", {
        startPosition: start, position: start, landed: startGround === true, crashed: false,
        rocketsUsed: 0, healthLost: null,
      }, before);
    }
    const jump = await deps.body.actions.pressKeys({
      keys: { jump: true },
      durationMs: 350,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    actions.push(actionRef(jump));
    if (jump.status === "cancelled") {
      return finish("cancelled", jump.stopReason ?? "aborted", "glide was cancelled during takeoff", {
        startPosition: start, position: start, landed: startGround === true, crashed: false,
        rocketsUsed: 0, healthLost: null,
      }, null);
    }
    if (actionIsUnknown(jump)) {
      return finish("unknown", "takeoff_unknown", "the takeoff result could not be confirmed", {
        startPosition: start, position: null, landed: false, crashed: false,
        rocketsUsed: 0, healthLost: null,
      }, null);
    }
    if (allowRockets && maxRockets > 0) {
      const blockedBeforeLaunchRocket = dispatchBlocker(context, request.signal, deadline, actions.length > 0);
      if (blockedBeforeLaunchRocket !== null) {
        return finish(blockedBeforeLaunchRocket.status, blockedBeforeLaunchRocket.stopReason, "glide stopped before the launch rocket", {
          startPosition: start, position: lastPosition, landed: false, crashed: false,
          rocketsUsed: 0, healthLost: null,
        }, null);
      }
      const result = await useRocket();
      if (result === "used") rocketsUsed += 1;
      else if (result === "cancelled") {
        return finish("cancelled", "aborted", "glide was cancelled during the launch rocket", {
          startPosition: start, position: lastPosition, landed: false, crashed: false,
          rocketsUsed, healthLost: null,
        }, null);
      } else if (result === "unknown") {
        return finish("unknown", "rocket_unknown", "the launch rocket effect is unknown", {
          startPosition: start, position: lastPosition, landed: false, crashed: false,
          rocketsUsed, healthLost: null,
        }, null);
      } else {
        rocketFailure = "rocket_not_confirmed";
      }
    }

    while (context.now() < deadline) {
      if (request.signal?.aborted) {
        return finish("cancelled", "aborted", "glide was cancelled", {
          startPosition: start, position: lastPosition, landed: lastGround === true,
          crashed: false, rocketsUsed,
          healthLost:
            startHealth !== null && lastHealth !== null ? Math.max(0, startHealth - lastHealth) : null,
        }, last);
      }
      if (!capabilityScopeCurrent(context)) {
        return finish("unknown", "scope_changed", "the environment changed during flight", {
          startPosition: start, position: lastPosition, landed: false, crashed: false,
          rocketsUsed, healthLost: null,
        }, last);
      }
      await sleep(GLIDE_BLOCK_MS, request.signal);
      const candidate = deps.body.captureSnapshot();
      const postWait = dispatchBlocker(context, request.signal, deadline, true);
      if (postWait !== null) {
        if (postWait.stopReason === "timeout") break;
        return finish(postWait.status, postWait.stopReason, "glide stopped after waiting: the delegation is no longer current", {
          startPosition: start, position: lastPosition, landed: lastGround === true, crashed: false,
          rocketsUsed, healthLost: null,
        }, last);
      }
      last = candidate;
      lastPosition = feetOf(last);
      lastGround = onGroundOf(last);
      if (lastPosition === null || previousPosition === null) {
        flightDistance = null;
      } else if (flightDistance !== null) {
        flightDistance += horizontalDistance(previousPosition, lastPosition);
      }
      previousPosition = lastPosition;
      const health = healthOf(last);
      const sampledDelta =
        health !== null && lastHealth !== null ? lastHealth - health : null;
      const flying = booleanValue(last, "self.elytra_flying");
      if (flying === true || lastGround === false) airborne = true;

      if (
        airborne &&
        lastGround === false &&
        sampledDelta !== null &&
        sampledDelta >= 3
      ) {
        crashed = true;
        diagnostics.push("health dropped at least 3 points while airborne");
        return finish("partial", "crashed", "glide observed a crash-like health drop while airborne", {
          startPosition: start,
          position: lastPosition,
          landed: false,
          crashed: true,
          rocketsUsed,
          healthLost:
            startHealth !== null && health !== null
              ? Math.max(0, startHealth - health)
              : null,
        }, last);
      }
      if (health !== null) lastHealth = health;

      if (lastGround === true && flying !== true) {
        const remaining =
          lastPosition === null ? null : horizontalDistance(lastPosition, target);
        const verticalGap =
          lastPosition === null ? null : Math.abs(lastPosition.y - target.y);
        if (
          remaining !== null &&
          remaining <= arrivalRadius &&
          verticalGap !== null &&
          verticalGap <= Math.max(2, arrivalRadius)
        ) {
          return finish("completed", null, "glide measured a landing inside the requested tolerance", {
            startPosition: start,
            position: lastPosition,
            landed: true,
            crashed: false,
            rocketsUsed,
            healthLost:
              startHealth !== null && health !== null
                ? Math.max(0, startHealth - health)
                : null,
          }, last);
        }
        return finish("partial", "landed_short", "the body landed outside the requested tolerance", {
          startPosition: start,
          position: lastPosition,
          landed: true,
          crashed: false,
          rocketsUsed,
          healthLost:
            startHealth !== null && health !== null ? Math.max(0, startHealth - health) : null,
        }, last);
      }

      if (lastPosition !== null) {
        const altitude = lastPosition.y - target.y;
        const remaining = horizontalDistance(lastPosition, target);
        const pitch = altitude < 4 || (remaining <= 20 && altitude < 8)
          ? 0.45
          : remaining <= 30
            ? Math.max(-0.3, Math.min(0.45, (altitude - 12) / 30))
            : -0.35;
        const blockedBeforeLook = dispatchBlocker(context, request.signal, deadline, actions.length > 0);
        if (blockedBeforeLook !== null) {
          if (blockedBeforeLook.stopReason === "timeout") break;
          return finish(blockedBeforeLook.status, blockedBeforeLook.stopReason, "glide stopped before the steering dispatch", {
            startPosition: start, position: lastPosition, landed: false, crashed: false,
            rocketsUsed, healthLost: null,
          }, last);
        }
        const look = await deps.body.actions.look({
          yaw: yawToward(lastPosition, target),
          pitch: Math.max(-0.6, Math.min(0.6, pitch)),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        actions.push(actionRef(look));
        if (look.status === "cancelled") {
          return finish("cancelled", look.stopReason ?? "aborted", "glide was cancelled", {
            startPosition: start, position: lastPosition, landed: false, crashed: false,
            rocketsUsed, healthLost: null,
          }, last);
        }
        if (actionIsUnknown(look)) {
          return finish("unknown", "look_unknown", "the flight steering outcome is unknown", {
            startPosition: start, position: lastPosition, landed: false, crashed: false,
            rocketsUsed, healthLost: null,
          }, null);
        }

        const needsHeight = altitude < 2 || (remaining > 40 && altitude < 6);
        if (
          allowRockets &&
          rocketFailure === null &&
          rocketsUsed < maxRockets &&
          needsHeight
        ) {
          const blockedBeforeRocket = dispatchBlocker(context, request.signal, deadline, actions.length > 0);
          if (blockedBeforeRocket !== null) {
            if (blockedBeforeRocket.stopReason === "timeout") break;
            return finish(blockedBeforeRocket.status, blockedBeforeRocket.stopReason, "glide stopped before a rocket dispatch", {
              startPosition: start, position: lastPosition, landed: false, crashed: false,
              rocketsUsed, healthLost: null,
            }, last);
          }
          const result = await useRocket();
          if (result === "used") rocketsUsed += 1;
          else if (result === "cancelled") {
            return finish("cancelled", "aborted", "glide was cancelled during a rocket use", {
              startPosition: start, position: lastPosition, landed: false, crashed: false,
              rocketsUsed, healthLost: null,
            }, last);
          } else if (result === "unknown") {
            return finish("unknown", "rocket_unknown", "a rocket effect is unknown; no further rocket is used", {
              startPosition: start, position: lastPosition, landed: false, crashed: false,
              rocketsUsed, healthLost: null,
            }, null);
          } else {
            rocketFailure = "rocket_not_confirmed";
          }
        }
      }
    }

    return finish(
      lastGround === true ? "partial" : "unknown",
      lastGround === true ? "landed_short" : "still_airborne",
      lastGround === true
        ? "glide ended after landing without confirming the target"
        : "glide ended while the body was still airborne; the landing is unknown",
      {
        startPosition: start,
        position: lastPosition,
        landed: lastGround === true,
        crashed,
        rocketsUsed,
        healthLost:
          startHealth !== null && lastHealth !== null
            ? Math.max(0, startHealth - lastHealth)
            : null,
      },
      last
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
        landed: false,
        crashed: false,
        rocketsUsed: 0,
        healthLost: null,
      },
      before
    );
  }
}
