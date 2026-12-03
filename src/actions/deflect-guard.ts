import type { MinecraftActionBotView, MinecraftActionVec3 } from "./bot.ts";
import {
  MinecraftActionInterruption, MinecraftActionRejection,
  type MinecraftActionExecution, type MinecraftActionOutcome,
} from "./execution.ts";
import { blockNameOf, finiteNumber, isPassableHitBlock, isRecord, readBlock, selfEyePosition, vec3Of } from "./targets.ts";
import type { MinecraftDeflectGuardActionRequest } from "./types.ts";

type ReleaseReason = "explicit" | "superseded" | "timeout" | "aborted" | "scope_changed" | "dead" |
  "min_health_reached" | "max_deflections" | "transport_error";

export const DEFLECT_MAX_INTERCEPT_DISTANCE = 5.5;
export const DEFLECT_DEFAULT_INTERCEPT_DISTANCE = 4.5;
const FIREBALL_DRAG = 0.95;
const CONFIRMATION_TICKS = 12;
const MAX_STRIKE_ATTEMPTS = 3;

type TrackState = {
  rawPos: MinecraftActionVec3;
  rawPosTick: number;
  rawVel: MinecraftActionVec3 | null;
  predPos: MinecraftActionVec3;
  estVel: MinecraftActionVec3;
  accel: MinecraftActionVec3 | null;
  strikes: number;
};

function offset(to: MinecraftActionVec3, from: MinecraftActionVec3) {
  return { x: to.x - from.x, y: to.y - from.y, z: to.z - from.z };
}

function dot(a: MinecraftActionVec3, b: MinecraftActionVec3) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function scale(vector: MinecraftActionVec3, factor: number) {
  return { x: vector.x * factor, y: vector.y * factor, z: vector.z * factor };
}

function advance(position: MinecraftActionVec3, velocity: MinecraftActionVec3, ticks = 1) {
  return { x: position.x + velocity.x * ticks, y: position.y + velocity.y * ticks, z: position.z + velocity.z * ticks };
}

function velocityChanged(velocity: MinecraftActionVec3, previous: MinecraftActionVec3 | null) {
  if (previous === null) return true;
  const change = offset(velocity, previous);
  return dot(change, change) > 1e-8;
}

function clearIntercept(
  bot: MinecraftActionBotView, eye: MinecraftActionVec3, ray: MinecraftActionVec3, reach: number,
) {
  for (let travelled = 0.2; travelled < reach; travelled += 0.2) {
    const ratio = travelled / reach;
    const block = readBlock(bot, {
      x: Math.floor(eye.x + ray.x * ratio),
      y: Math.floor(eye.y + ray.y * ratio),
      z: Math.floor(eye.z + ray.z * ratio),
    });
    if (block.status !== "observed") return false;
    const name = blockNameOf(block.block);
    if (name === null || (!isPassableHitBlock(name) && !(isRecord(block.block) && block.block.boundingBox === "empty"))) {
      return false;
    }
  }
  return true;
}

/** Owns the background interception interval on one connection. */
export function createDeflectGuard(onReleaseError: (actionId: string, error: unknown) => void) {
  let release: ((reason: ReleaseReason) => void) | undefined;
  let lastRelease = { heldDurationMs: 0, projectilesObserved: 0, attempts: 0, deflectionsConfirmed: 0,
    releaseReason: "explicit" as ReleaseReason };

  async function execute(
    execution: MinecraftActionExecution, request: MinecraftDeflectGuardActionRequest,
  ): Promise<MinecraftActionOutcome> {
    const {
      state, maxDurationMs = 60_000, aimMode = "return_to_sender", returnTargetEntityId,
      maxDeflections, minHealth, maxInterceptDistance = DEFLECT_DEFAULT_INTERCEPT_DISTANCE, signal,
    } = request;
    if ((state !== "hold" && state !== "release") ||
        !Number.isInteger(maxDurationMs) || maxDurationMs < 1_000 || maxDurationMs > 120_000 ||
        (aimMode !== "return_to_sender" && aimMode !== "away") ||
        (returnTargetEntityId !== undefined && (!Number.isSafeInteger(returnTargetEntityId) || returnTargetEntityId < 0)) ||
        (maxDeflections !== undefined && (!Number.isInteger(maxDeflections) || maxDeflections < 1 || maxDeflections > 16)) ||
        (minHealth !== undefined && (!Number.isFinite(minHealth) || minHealth < 0 || minHealth > 19)) ||
        !Number.isFinite(maxInterceptDistance) || maxInterceptDistance < 2 ||
        maxInterceptDistance > DEFLECT_MAX_INTERCEPT_DISTANCE) {
      throw new MinecraftActionRejection("invalid_input", "Invalid deflection guard state, aim, or bounds");
    }
    execution.checkContext();
    if (execution.signal.aborted) {
      throw new MinecraftActionInterruption(execution.abortCause() ?? "aborted", "Deflection guard interrupted");
    }
    const { bot } = execution;
    const { attack, look, on, removeListener } = bot;
    if (state === "hold" && (typeof attack !== "function" || typeof look !== "function" ||
        typeof on !== "function" || typeof removeListener !== "function")) {
      throw new MinecraftActionRejection("unsupported", "The transport cannot watch and strike large fireballs");
    }
    execution.markStarted();
    const facts = execution.runSdk(() => {
      if (state === "release") {
        const wasDeflecting = release !== undefined;
        release?.("explicit");
        return { deflecting: false as const, wasDeflecting, ...lastRelease };
      }

      release?.("superseded");
      const startedAt = execution.now();
      const observed = new Set<number>();
      const deflected = new Set<number>();
      const tracks = new Map<number, TrackState>();
      const pending = new Map<number, {
        pos: MinecraftActionVec3; rawVel: MinecraftActionVec3 | null; velocity: MinecraftActionVec3;
        health: number | null; tick: number;
      }>();
      let tick = 0;
      let attempts = 0;
      let deflectionsConfirmed = 0;

      const stop = (reason: ReleaseReason) => {
        if (release !== stop) return;
        release = undefined;
        lastRelease = {
          heldDurationMs: Math.max(0, execution.now() - startedAt), projectilesObserved: observed.size,
          attempts, deflectionsConfirmed, releaseReason: reason,
        };
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        removeListener!.call(bot, "physicsTick", onTick);
        removeListener!.call(bot, "end", onEnd);
        removeListener!.call(bot, "death", onDeath);
      };
      const onAbort = () => stop("aborted");
      const onEnd = () => stop("scope_changed");
      const onDeath = () => stop("dead");
      const onTransportError = (error: unknown) => {
        stop("transport_error");
        onReleaseError(execution.actionId, error);
      };
      const onTick = () => {
        if (release !== stop) return;
        try { execution.checkContext(); }
        catch { stop("scope_changed"); return; }

        const health = finiteNumber(bot.health);
        if (health !== null && health <= 0) { stop("dead"); return; }
        if (minHealth !== undefined && health !== null && health <= minHealth) {
          stop("min_health_reached");
          return;
        }
        const eye = selfEyePosition(bot);
        const entities = bot.entities;
        if (eye === null || !isRecord(entities)) return;
        tick += 1;

        for (const [id, hit] of pending) {
          if (health !== null && hit.health !== null && health < hit.health) {
            pending.delete(id);
            continue;
          }
          const entity = entities[id];
          let confirmed = false;
          if (entity === undefined) {
            confirmed = health !== null && hit.health !== null;
          } else if (isRecord(entity) && entity.isValid !== false) {
            const position = vec3Of(entity.position);
            if (position !== null) {
              const relative = offset(position, eye);
              const away = (motion: MinecraftActionVec3) =>
                dot(relative, motion) > 0.05 * Math.sqrt(dot(relative, relative)) &&
                dot(hit.velocity, motion) < 0.9 * Math.sqrt(dot(hit.velocity, hit.velocity) * dot(motion, motion));
              const velocity = vec3Of(entity.velocity);
              confirmed = (velocity !== null && velocityChanged(velocity, hit.rawVel) && away(velocity)) ||
                away(offset(position, hit.pos));
              hit.pos = position;
            }
          }
          if (confirmed) {
            deflected.add(id);
            deflectionsConfirmed += 1;
            if (maxDeflections !== undefined && deflectionsConfirmed >= maxDeflections) {
              stop("max_deflections");
              return;
            }
          }
          if (confirmed || entity === undefined || tick >= hit.tick + CONFIRMATION_TICKS) pending.delete(id);
        }

        for (const id of tracks.keys()) {
          if (entities[id] === undefined) tracks.delete(id);
        }
        for (const key in entities) {
          const entity = entities[key];
          if (!isRecord(entity) || (entity.name !== "fireball" && entity.name !== "minecraft:fireball") ||
              entity.isValid === false) continue;
          const id = Number(key);
          if (deflected.has(id)) continue;
          const position = vec3Of(entity.position);
          if (position === null) continue;
          const rawVel = vec3Of(entity.velocity);
          const speed = rawVel === null ? 0 : Math.sqrt(dot(rawVel, rawVel));
          let track = tracks.get(id);
          if (track === undefined) {
            // The spawn packet carries power for a newly spawned large fireball.
            const accel = speed >= 0.03 && speed <= 0.18 ? rawVel : null;
            track = {
              rawPos: position, rawPosTick: tick, rawVel, predPos: position,
              estVel: speed > 0.18 && rawVel !== null ? rawVel : { x: 0, y: 0, z: 0 },
              accel, strikes: 0,
            };
            tracks.set(id, track);
          } else {
            const displacement = offset(position, track.rawPos);
            const velChanged = rawVel !== null && velocityChanged(rawVel, track.rawVel);
            if (dot(displacement, displacement) > 1e-8) {
              const dt = Math.max(1, tick - track.rawPosTick);
              const average = scale(displacement, 1 / dt);
              track.predPos = position;
              track.estVel = average;
              if (velChanged && speed > 0.15) {
                track.estVel = rawVel;
                track.accel = null;
              } else if (track.accel !== null) {
                if (dot(average, track.accel) > 0.9 * Math.sqrt(dot(average, average) * dot(track.accel, track.accel))) {
                  // Convert the packet interval's mean speed to its end speed under vanilla drag.
                  const terminal = scale(track.accel, FIREBALL_DRAG / (1 - FIREBALL_DRAG));
                  const retention = FIREBALL_DRAG ** dt;
                  const meanRetention = (1 - retention) / (dt * (1 - FIREBALL_DRAG));
                  track.estVel = advance(terminal, offset(average, terminal), retention / meanRetention);
                } else {
                  track.accel = null;
                }
              }
              track.rawPos = position;
              track.rawPosTick = tick;
              track.rawVel = rawVel;
            } else {
              if (velChanged && speed > 0.01) {
                track.rawVel = rawVel;
                if (speed > 0.18) {
                  track.estVel = rawVel;
                  track.accel = null;
                }
              }
              if (track.accel !== null) {
                track.predPos = advance(track.predPos, track.estVel);
                track.estVel = scale(advance(track.estVel, track.accel), FIREBALL_DRAG);
              } else if (dot(track.estVel, track.estVel) > 0.0001) {
                track.predPos = advance(track.predPos, track.estVel);
              }
            }
          }
          const velocity = track.estVel;
          const relative = offset(track.predPos, eye);
          const closing = -dot(relative, velocity);
          if (closing <= 0.05 * Math.sqrt(dot(relative, relative))) continue;
          const closestTick = closing / dot(velocity, velocity);
          const closestDistance = Math.hypot(
            relative.x + velocity.x * closestTick,
            relative.y + velocity.y * closestTick,
            relative.z + velocity.z * closestTick,
          );
          if (closestDistance > 4.5) continue;
          observed.add(id);

          const hit = pending.get(id);
          if (track.strikes >= MAX_STRIKE_ATTEMPTS || (track.strikes > 0 && hit?.tick !== tick - 1)) continue;
          const ray = dot(relative, relative) <= maxInterceptDistance ** 2
            ? relative : advance(relative, velocity, Math.min(1, closestTick));
          const reach = Math.sqrt(dot(ray, ray));
          if (reach > maxInterceptDistance || !clearIntercept(bot, eye, ray, reach)) continue;

          const target = aimMode === "return_to_sender" && returnTargetEntityId !== undefined
            ? entities[returnTargetEntityId] : undefined;
          let aim = { x: -velocity.x, y: -velocity.y, z: -velocity.z };
          if (isRecord(target) && target.isValid !== false) {
            const targetPosition = vec3Of(target.position);
            if (targetPosition !== null) {
              const height = finiteNumber(target.height) ?? (target.name === "ghast" || target.name === "minecraft:ghast" ? 4 : 1.8);
              aim = offset({ ...targetPosition, y: targetPosition.y + height / 2 }, eye);
            }
          }
          const horizontal = Math.hypot(aim.x, aim.z);
          const yaw = horizontal > 1e-6 ? Math.atan2(-aim.x, -aim.z) :
            (isRecord(bot.entity) ? finiteNumber(bot.entity.yaw) : null) ?? 0;
          const pitch = aimMode === "away" ? Math.PI / 6 : Math.atan2(aim.y, horizontal);
          try {
            const looking = look!.call(bot, yaw, pitch, true);
            looking?.catch(onTransportError);
            // Force-look changes the local pose synchronously. The normal physics
            // packet is sent after this event; the attack needs the server aim first.
            bot._client?.write?.("look", {
              yaw: (Math.PI - yaw) * (180 / Math.PI), pitch: -pitch * (180 / Math.PI),
              onGround: isRecord(bot.entity) && bot.entity.onGround === true,
            });
            pending.set(id, { pos: position, rawVel, velocity, health, tick });
            track.strikes += 1;
            attempts += 1;
            attack!.call(bot, entity);
          } catch (error) {
            onTransportError(error);
            return;
          }
        }
      };
      const timer = setTimeout(() => stop("timeout"), maxDurationMs);
      timer.unref();
      release = stop;
      on!.call(bot, "physicsTick", onTick);
      on!.call(bot, "end", onEnd);
      on!.call(bot, "death", onDeath);
      signal?.addEventListener("abort", onAbort, { once: true });
      return {
        deflecting: true as const, aimMode, maxDurationMs,
        ...(returnTargetEntityId !== undefined && { returnTargetEntityId }),
        ...(maxDeflections !== undefined && { maxDeflections }),
        ...(minHealth !== undefined && { minHealth }),
      };
    });
    return {
      status: "completed", sdkOutcome: "returned", observedOutcome: "confirmed", stopReason: null,
      expectedEffects: [{ kind: "self.deflect_guard", target: "self", expected: state === "hold" }],
      observedEffects: [
        { kind: "self.deflect_guard", target: "self", observed: facts, source: "control_state", observedAt: execution.now() },
      ],
      effectsKnown: true, attribution: "exact_target_effect",
      evidenceRefs: [`control:${execution.actionId}:deflect_guard`],
      summary: facts.deflecting ? `Deflection guard armed for up to ${maxDurationMs} ms` :
        facts.wasDeflecting ? `Deflection guard released after ${facts.heldDurationMs} ms` : "Deflection guard is idle",
    };
  }

  return {
    execute,
    get deflecting(): boolean | null { return release !== undefined; },
    reset: (reason: "scope_changed" | "dead" = "scope_changed") => release?.(reason),
  };
}
