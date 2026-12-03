/**
 * B05 bounded single-cast fishing primitive (`fish_cast`).
 *
 * Performs at most one cast -> wait for an observed MC 1.20.1 bite signal ->
 * reel-in -> inventory pickup check. Never loops, never selects a fishing spot
 * or food strategy, and never fabricates a bite or catch.
 */

import type { MinecraftActionBotView } from "./bot.ts";
import type { MinecraftActionExecution, MinecraftActionOutcome } from "./execution.ts";
import {
  assertTimeoutBound,
  prepareHeldItem,
  readbackEffect,
  reject,
  validateInventorySlot,
} from "./primitives.ts";
import {
  countDelta,
  countSignature,
  describeError,
  finiteNumber,
  isRecord,
} from "./targets.ts";
import type { MinecraftFishCastActionRequest } from "./types.ts";

const MIN_WAIT_MS = 1_000;
const MAX_WAIT_MS = 30_000;
const PICKUP_SETTLE_MS = 1_200;
const PICKUP_POLL_MS = 100;
const SOUND_SPLASH_MAX_DISTANCE = 2.5;
const PARTICLE_BITE_MAX_HORIZONTAL = 1.5;
const DEFAULT_BOBBER_ENTITY_TYPE_ID = 123;
const DEFAULT_BITING_METADATA_KEY = 9;
const DEFAULT_FISHING_PARTICLE_ID = 27;
const DEFAULT_BUBBLE_PARTICLE_ID = 4;

type BiteSignalKind = "entity_metadata" | "sound_splash" | "particles";

interface Vec3Point {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

interface FishingRegistryInfo {
  readonly bobberTypeId: number;
  readonly bitingMetadataKey: number;
  readonly fishingParticleId: number;
  readonly bubbleParticleId: number;
  readonly sounds: Readonly<Record<number, { readonly name?: unknown } | undefined>> | null;
}

function readFishingRegistry(bot: MinecraftActionBotView): FishingRegistryInfo {
  const reg = isRecord(bot.registry) ? bot.registry : null;
  const entitiesByName = isRecord(reg?.entitiesByName) ? reg.entitiesByName : null;
  const bobber = isRecord(entitiesByName?.fishing_bobber) ? entitiesByName.fishing_bobber : null;
  const bobberTypeId = finiteNumber(bobber?.id) ?? DEFAULT_BOBBER_ENTITY_TYPE_ID;
  let bitingMetadataKey = DEFAULT_BITING_METADATA_KEY;
  if (Array.isArray(bobber?.metadataKeys)) {
    const idx = bobber.metadataKeys.indexOf("biting");
    if (idx >= 0) bitingMetadataKey = idx;
  }
  const particlesByName = isRecord(reg?.particlesByName) ? reg.particlesByName : null;
  const fishingParticle = isRecord(particlesByName?.fishing) ? particlesByName.fishing : null;
  const bubbleParticle = isRecord(particlesByName?.bubble) ? particlesByName.bubble : null;
  const fishingParticleId = finiteNumber(fishingParticle?.id) ?? DEFAULT_FISHING_PARTICLE_ID;
  const bubbleParticleId = finiteNumber(bubbleParticle?.id) ?? DEFAULT_BUBBLE_PARTICLE_ID;
  const sounds = isRecord(reg?.sounds)
    ? (reg.sounds as Readonly<Record<number, { readonly name?: unknown } | undefined>>)
    : null;
  return { bobberTypeId, bitingMetadataKey, fishingParticleId, bubbleParticleId, sounds };
}

function readSelfEntityId(bot: MinecraftActionBotView): number | null {
  return isRecord(bot.entity) ? finiteNumber(bot.entity.id) : null;
}

function readPoint(value: unknown): Vec3Point | null {
  if (!isRecord(value)) return null;
  const x = finiteNumber(value.x);
  const y = finiteNumber(value.y);
  const z = finiteNumber(value.z);
  return x !== null && y !== null && z !== null ? { x, y, z } : null;
}

function readEntityById(bot: MinecraftActionBotView, entityId: number): Record<string, unknown> | null {
  if (!isRecord(bot.entities)) return null;
  const entry = (bot.entities as Readonly<Record<string, unknown>>)[String(entityId)];
  return isRecord(entry) ? entry : null;
}

function existingBobberIds(bot: MinecraftActionBotView): Set<number> {
  const ids = new Set<number>();
  if (!isRecord(bot.entities)) return ids;
  for (const [key, entry] of Object.entries(bot.entities)) {
    if (!isRecord(entry) || entry.name !== "fishing_bobber") continue;
    const id = finiteNumber(entry.id) ?? Number(key);
    if (Number.isInteger(id)) ids.add(id);
  }
  return ids;
}

function resolveSoundName(packet: Record<string, unknown>, sounds: FishingRegistryInfo["sounds"]): string | null {
  if (typeof packet.soundName === "string" && packet.soundName.length > 0) {
    return packet.soundName.replace(/^minecraft:/, "");
  }
  const holder = isRecord(packet.sound) ? packet.sound : null;
  if (holder !== null && isRecord(holder.data) && typeof holder.data.soundName === "string") {
    return holder.data.soundName.replace(/^minecraft:/, "");
  }
  const rawId = holder !== null ? finiteNumber(holder.soundId) : finiteNumber(packet.soundId);
  if (rawId === null || !Number.isInteger(rawId) || rawId < 0 || sounds === null) return null;
  // Mineflayer 1.20.1 minecraft-data sounds table is 1-based (sounds[0] is undefined).
  const lookupIndex = sounds[0] === undefined && typeof sounds[1]?.name === "string" ? rawId + 1 : rawId;
  const name = sounds[lookupIndex]?.name;
  return typeof name === "string" && name.length > 0 ? name.replace(/^minecraft:/, "") : null;
}

function isBiteParticlePacket(
  packet: Record<string, unknown>,
  info: FishingRegistryInfo,
  bobberPos: Vec3Point
): boolean {
  const count = finiteNumber(packet.amount) ?? finiteNumber(packet.particles);
  if (count !== 6) return false;
  const particleObj = isRecord(packet.particle) ? packet.particle : null;
  const particleType = typeof particleObj?.type === "string" ? particleObj.type.replace(/^minecraft:/, "") : null;
  const particleId = finiteNumber(packet.particleId);
  const matchesType =
    particleType === "fishing" ||
    particleType === "bubble" ||
    particleId === info.fishingParticleId ||
    particleId === info.bubbleParticleId;
  if (!matchesType) return false;
  const px = finiteNumber(packet.x);
  const pz = finiteNumber(packet.z);
  if (px === null || pz === null) return false;
  return Math.hypot(px - bobberPos.x, pz - bobberPos.z) <= PARTICLE_BITE_MAX_HORIZONTAL;
}

function readPositiveCatchDeltas(
  before: Map<string, number> | null,
  after: Map<string, number> | null
): readonly { readonly item: string; readonly count: number }[] {
  return countDelta(before, after)
    .filter((entry) => entry.item !== "fishing_rod" && entry.delta !== null && entry.delta > 0)
    .map((entry) => Object.freeze({ item: entry.item, count: entry.delta! }));
}

async function waitForPickupDelta(
  execution: MinecraftActionExecution,
  before: Map<string, number> | null
): Promise<readonly { readonly item: string; readonly count: number }[]> {
  const immediate = readPositiveCatchDeltas(before, countSignature(execution.bot));
  if (immediate.length > 0 || before === null) return immediate;
  const deadline = execution.now() + PICKUP_SETTLE_MS;
  while (execution.now() < deadline && !execution.signal.aborted) {
    await new Promise<void>((resolve) => {
      const remaining = Math.max(10, Math.min(PICKUP_POLL_MS, deadline - execution.now()));
      const timer = setTimeout(() => {
        execution.signal.removeEventListener("abort", onAbort);
        resolve();
      }, remaining);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      execution.signal.addEventListener("abort", onAbort, { once: true });
    });
    const observed = readPositiveCatchDeltas(before, countSignature(execution.bot));
    if (observed.length > 0) return observed;
  }
  return readPositiveCatchDeltas(before, countSignature(execution.bot));
}

export async function executeFishCast(
  execution: MinecraftActionExecution,
  request: MinecraftFishCastActionRequest
): Promise<MinecraftActionOutcome> {
  validateInventorySlot(request.inventorySlot);
  if (!Number.isInteger(request.maxWaitMs) || request.maxWaitMs < MIN_WAIT_MS || request.maxWaitMs > MAX_WAIT_MS) {
    reject("invalid_input", `maxWaitMs must be an integer between ${MIN_WAIT_MS} and ${MAX_WAIT_MS}`);
  }
  assertTimeoutBound(request.timeoutMs, 36_000, "timeoutMs");
  const { bot } = execution;
  const activateItem = bot.activateItem?.bind(bot);
  const client = bot._client;
  if (typeof activateItem !== "function" || typeof client?.on !== "function" || typeof client.removeListener !== "function") {
    reject("unsupported", "the transport does not support bounded fishing bite observation");
  }

  execution.markStarted();
  execution.checkContext();

  const prepared = await prepareHeldItem(execution, "fishing_rod", request.inventorySlot);
  if (prepared.kind === "outcome") return prepared.outcome;
  const inventoryBefore = countSignature(bot);
  const regInfo = readFishingRegistry(bot);
  const selfEntityId = readSelfEntityId(bot);
  const preExisting = existingBobberIds(bot);

  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "fishing.cast",
      target: "self",
      expected: { item: "fishing_rod", maxWaitMs: request.maxWaitMs },
    }),
  ]);

  let bobberId: number | null = null;
  let spawnBobberPos: Vec3Point | null = null;
  let castInvoked = false;
  let reeled = false;

  const currentBobberPos = (): Vec3Point | null => {
    if (bobberId !== null) {
      const live = readEntityById(bot, bobberId);
      const livePos = readPoint(live?.position);
      if (livePos !== null) return livePos;
    }
    return spawnBobberPos;
  };

  const reelIfOut = (): boolean => {
    if (reeled || !castInvoked) return false;
    // Avoid re-casting if the bobber was already destroyed by the server.
    if (bobberId !== null && isRecord(bot.entities) && readEntityById(bot, bobberId) === null) {
      return false;
    }
    try {
      activateItem(false);
      reeled = true;
      return true;
    } catch {
      return false;
    }
  };

  type WaitOutcome =
    | { readonly kind: "bite"; readonly signal: BiteSignalKind }
    | { readonly kind: "timeout" }
    | { readonly kind: "bobber_lost" }
    | { readonly kind: "cancelled" }
    | { readonly kind: "cast_failed"; readonly error: unknown };

  const waitOutcome = await new Promise<WaitOutcome>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const onSpawnEntity = (packet: unknown): void => {
      if (settled || bobberId !== null || !isRecord(packet)) return;
      const entityId = finiteNumber(packet.entityId);
      if (entityId === null || preExisting.has(entityId)) return;
      const typeId = finiteNumber(packet.type);
      const liveEntity = readEntityById(bot, entityId);
      const isBobber = typeId === regInfo.bobberTypeId || liveEntity?.name === "fishing_bobber";
      if (!isBobber) return;
      const ownerData = finiteNumber(packet.objectData);
      if (selfEntityId !== null && ownerData !== null && ownerData !== 0 && ownerData !== selfEntityId) {
        return;
      }
      bobberId = entityId;
      spawnBobberPos = readPoint(packet);
    };

    const onEntityMetadata = (packet: unknown): void => {
      if (settled || bobberId === null || !isRecord(packet)) return;
      if (finiteNumber(packet.entityId) !== bobberId || !Array.isArray(packet.metadata)) return;
      for (const entry of packet.metadata) {
        if (!isRecord(entry)) continue;
        if (entry.key === regInfo.bitingMetadataKey && (entry.value === true || entry.value === 1)) {
          finish({ kind: "bite", signal: "entity_metadata" });
          return;
        }
      }
    };

    const onSoundPacket = (packet: unknown): void => {
      if (settled || bobberId === null || !isRecord(packet)) return;
      const name = resolveSoundName(packet, regInfo.sounds);
      if (name !== "entity.fishing_bobber.splash") return;
      const pos = currentBobberPos();
      const px = finiteNumber(packet.x);
      const py = finiteNumber(packet.y);
      const pz = finiteNumber(packet.z);
      if (pos === null || px === null || py === null || pz === null) return;
      const dist = Math.hypot(px / 8 - pos.x, py / 8 - pos.y, pz / 8 - pos.z);
      if (dist > SOUND_SPLASH_MAX_DISTANCE) return;
      finish({ kind: "bite", signal: "sound_splash" });
    };

    const onParticles = (packet: unknown): void => {
      if (settled || bobberId === null || !isRecord(packet)) return;
      const pos = currentBobberPos();
      if (pos === null) return;
      if (isBiteParticlePacket(packet, regInfo, pos)) {
        finish({ kind: "bite", signal: "particles" });
      }
    };

    const onEntityDestroy = (packet: unknown): void => {
      if (settled || bobberId === null || !isRecord(packet) || !Array.isArray(packet.entityIds)) return;
      if (packet.entityIds.includes(bobberId)) {
        bobberId = null;
        finish({ kind: "bobber_lost" });
      }
    };

    const onAbort = (): void => {
      finish({ kind: "cancelled" });
    };

    const finish = (outcome: WaitOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      client.removeListener!("spawn_entity", onSpawnEntity);
      client.removeListener!("entity_metadata", onEntityMetadata);
      client.removeListener!("sound_effect", onSoundPacket);
      client.removeListener!("named_sound_effect", onSoundPacket);
      client.removeListener!("world_particles", onParticles);
      client.removeListener!("entity_destroy", onEntityDestroy);
      execution.signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    client.on!("spawn_entity", onSpawnEntity);
    client.on!("entity_metadata", onEntityMetadata);
    client.on!("sound_effect", onSoundPacket);
    client.on!("named_sound_effect", onSoundPacket);
    client.on!("world_particles", onParticles);
    client.on!("entity_destroy", onEntityDestroy);
    execution.signal.addEventListener("abort", onAbort, { once: true });

    if (execution.signal.aborted) {
      finish({ kind: "cancelled" });
      return;
    }

    try {
      castInvoked = true;
      activateItem(false);
    } catch (error) {
      castInvoked = false;
      finish({ kind: "cast_failed", error });
      return;
    }

    if (!settled) {
      timer = setTimeout(() => finish({ kind: "timeout" }), request.maxWaitMs);
    }
  });

  if (waitOutcome.kind === "cast_failed") {
    return Object.freeze({
      status: "failed",
      sdkOutcome: "threw",
      observedOutcome: "not_observed",
      stopReason: "cast_failed",
      expectedEffects,
      observedEffects: Object.freeze([]),
      effectsKnown: true,
      attribution: "not_observed",
      evidenceRefs: Object.freeze([]),
      summary: `fishing cast failed: ${describeError(waitOutcome.error)}`,
    });
  }

  if (waitOutcome.kind === "cancelled") {
    reelIfOut();
    const stopReason = execution.abortCause() ?? "aborted";
    return Object.freeze({
      status: "cancelled",
      sdkOutcome: "returned",
      observedOutcome: "not_observed",
      stopReason,
      expectedEffects,
      observedEffects: Object.freeze([
        readbackEffect(execution, "fishing.result", "self", {
          biteObserved: false,
          biteSignal: null,
          reeled,
          caughtItems: [],
        }),
      ]),
      effectsKnown: true,
      attribution: "not_observed",
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:fishing`]),
      summary: reeled
        ? "fishing cast cancelled and reeled in"
        : "fishing cast cancelled",
    });
  }

  if (waitOutcome.kind === "bobber_lost") {
    const caughtItems = readPositiveCatchDeltas(inventoryBefore, countSignature(bot));
    return Object.freeze({
      status: "partial",
      sdkOutcome: "returned",
      observedOutcome: "not_observed",
      stopReason: "bobber_lost",
      expectedEffects,
      observedEffects: Object.freeze([
        readbackEffect(execution, "fishing.result", "self", {
          biteObserved: false,
          biteSignal: null,
          reeled: false,
          caughtItems,
        }),
      ]),
      effectsKnown: true,
      attribution: "not_observed",
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:fishing`]),
      summary: "fishing bobber disappeared before a bite was observed (line may have snagged or broken)",
    });
  }

  if (waitOutcome.kind === "timeout") {
    reelIfOut();
    return Object.freeze({
      status: "partial",
      sdkOutcome: "returned",
      observedOutcome: "not_observed",
      stopReason: "no_bite",
      expectedEffects,
      observedEffects: Object.freeze([
        readbackEffect(execution, "fishing.result", "self", {
          biteObserved: false,
          biteSignal: null,
          reeled,
          caughtItems: [],
        }),
      ]),
      effectsKnown: true,
      attribution: "not_observed",
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:fishing`]),
      summary: `fishing cast completed and reeled in after ${request.maxWaitMs}ms with no bite observed`,
    });
  }

  // Bite observed: reel in immediately and check for observed inventory gain.
  reelIfOut();
  const caughtItems = await waitForPickupDelta(execution, inventoryBefore);
  const catchText =
    caughtItems.length > 0
      ? `caught ${caughtItems.map((entry) => `${entry.item} x${entry.count}`).join(", ")}`
      : `no inventory increase observed within ${PICKUP_SETTLE_MS}ms (catch may have landed nearby as a drop or missed)`;

  return Object.freeze({
    status: "completed",
    sdkOutcome: "returned",
    observedOutcome: "confirmed",
    stopReason: null,
    expectedEffects,
    observedEffects: Object.freeze([
      readbackEffect(execution, "fishing.result", "self", {
        biteObserved: true,
        biteSignal: waitOutcome.signal,
        reeled,
        caughtItems,
      }),
    ]),
    effectsKnown: true,
    attribution: "exact_target_effect",
    evidenceRefs: Object.freeze([`readback:${execution.actionId}:fishing`]),
    summary: `fishing bite observed (${waitOutcome.signal}) and reeled in; ${catchText}`,
  });
}
