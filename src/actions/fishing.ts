/**
 * B05 bounded single-cast fishing primitive (`fish_cast`).
 *
 * Performs at most one cast -> wait for an observed MC 1.20.1 bite signal ->
 * reel-in -> inventory pickup check. Never loops, never selects a fishing spot
 * or food strategy, and never fabricates a bite or catch.
 */

import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import type { MinecraftActionBotView } from "./bot.ts";
import type { MinecraftActionExecution, MinecraftActionOutcome } from "./execution.ts";
import {
  assertTimeoutBound,
  prepareHeldItem,
  readNearbyDropEntities,
  readbackEffect,
  reject,
  validateInventorySlot,
} from "./primitives.ts";
import {
  blockNameOf,
  countDelta,
  countSignature,
  describeError,
  distance,
  finiteNumber,
  horizontalDistance,
  isRecord,
  readBlock,
  selfPosition,
} from "./targets.ts";
import type { MinecraftFishCastActionRequest } from "./types.ts";

const MIN_WAIT_MS = 1_000;
const MAX_WAIT_MS = 60_000;
const MAX_TIMEOUT_MS = 66_000;
const PICKUP_SETTLE_MS = 1_200;
const PICKUP_POLL_MS = 100;
const LANDING_POLL_MS = 200;
const LANDING_MIN_STATIONARY_MS = 350;
const LANDING_MAX_CHECK_MS = 2_500;
const LANDING_SETTLE_MS = 2_200;
const LANDING_STATIONARY_EPSILON = 0.08;
const FLOAT_SURFACE_MAX_FRAC_Y = 0.45;
const OPEN_SKY_SCAN_HEIGHT = 64;
const WORLD_MAX_BUILD_Y = 319;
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

interface BobberEnvironmentFacts {
  readonly bobberPos: MinecraftBlockPosition;
  readonly bobberInWater: boolean;
  readonly bobberBlock: string;
  readonly openSky: boolean | null;
  readonly skyBlocker: string | null;
  readonly openWater: boolean | null;
  readonly waterSurfaceCells: number | null;
}

type BobberContactResult =
  | {
      readonly kind: "in_water";
      readonly waterCell: MinecraftBlockPosition;
      readonly bobberBlock: string;
    }
  | {
      readonly kind: "out_of_water";
      readonly pos: MinecraftBlockPosition;
      readonly block: string;
      readonly groundedSurface: boolean;
    }
  | { readonly kind: "unknown" };

function isWaterBlockName(name: string | null): boolean {
  return name === "water" || name === "flowing_water" || name === "bubble_column";
}

function isAirLikeBlockName(name: string | null): boolean {
  return name === "air" || name === "cave_air" || name === "void_air";
}

function readObservedBlockName(bot: MinecraftActionBotView, pos: MinecraftBlockPosition): string | null {
  const sample = readBlock(bot, pos);
  if (sample.status !== "observed") return null;
  const name = blockNameOf(sample.block);
  return name === null ? null : name.replace(/^minecraft:/, "");
}

function inspectBobberContact(bot: MinecraftActionBotView, pos: Vec3Point): BobberContactResult {
  const bx = Math.floor(pos.x);
  const by = Math.floor(pos.y);
  const bz = Math.floor(pos.z);
  const fracY = pos.y - by;
  const atBlock = readObservedBlockName(bot, { x: bx, y: by, z: bz });
  if (atBlock === null) return { kind: "unknown" };
  if (isWaterBlockName(atBlock)) {
    return { kind: "in_water", waterCell: { x: bx, y: by, z: bz }, bobberBlock: atBlock };
  }
  const belowBlock = readObservedBlockName(bot, { x: bx, y: by - 1, z: bz });
  if (fracY <= FLOAT_SURFACE_MAX_FRAC_Y && isWaterBlockName(belowBlock)) {
    return { kind: "in_water", waterCell: { x: bx, y: by - 1, z: bz }, bobberBlock: belowBlock! };
  }
  if (isAirLikeBlockName(atBlock) && belowBlock === null) {
    return { kind: "unknown" };
  }
  const atSolid = !isAirLikeBlockName(atBlock);
  const belowSolid =
    belowBlock !== null && !isAirLikeBlockName(belowBlock) && !isWaterBlockName(belowBlock);
  return {
    kind: "out_of_water",
    pos: { x: bx, y: by, z: bz },
    block: atSolid ? atBlock : (belowBlock ?? atBlock),
    groundedSurface: atSolid || belowSolid,
  };
}

function sampleWaterEnvironment(
  bot: MinecraftActionBotView,
  waterCell: MinecraftBlockPosition,
  bobberBlock: string
): BobberEnvironmentFacts {
  let openSky: boolean | null = true;
  let skyBlocker: string | null = null;
  const topY = Math.min(WORLD_MAX_BUILD_Y, waterCell.y + OPEN_SKY_SCAN_HEIGHT);
  for (let y = waterCell.y + 1; y <= topY; y += 1) {
    const aboveName = readObservedBlockName(bot, { x: waterCell.x, y, z: waterCell.z });
    if (aboveName === null) {
      openSky = null;
      break;
    }
    if (!isAirLikeBlockName(aboveName)) {
      openSky = false;
      skyBlocker = `${aboveName}@(${waterCell.x},${y},${waterCell.z})`;
      break;
    }
  }

  let waterSurfaceCells = 0;
  let surfaceObserved = 0;
  let openWaterPossible = true;
  let openWaterUnknown = false;
  for (let dx = -2; dx <= 2; dx += 1) {
    for (let dz = -2; dz <= 2; dz += 1) {
      const cx = waterCell.x + dx;
      const cz = waterCell.z + dz;
      const surfaceName = readObservedBlockName(bot, { x: cx, y: waterCell.y, z: cz });
      if (surfaceName === null) {
        openWaterUnknown = true;
      } else {
        surfaceObserved += 1;
        if (isWaterBlockName(surfaceName)) {
          waterSurfaceCells += 1;
        } else {
          openWaterPossible = false;
        }
      }
      if (openWaterPossible) {
        const belowName = readObservedBlockName(bot, { x: cx, y: waterCell.y - 1, z: cz });
        if (belowName === null) openWaterUnknown = true;
        else if (!isWaterBlockName(belowName)) openWaterPossible = false;
      }
      if (openWaterPossible) {
        for (const dy of [1, 2] as const) {
          const aboveName = readObservedBlockName(bot, { x: cx, y: waterCell.y + dy, z: cz });
          if (aboveName === null) openWaterUnknown = true;
          else if (!isAirLikeBlockName(aboveName) && aboveName !== "lily_pad") {
            openWaterPossible = false;
            break;
          }
        }
      }
    }
  }

  return Object.freeze({
    bobberPos: Object.freeze({ ...waterCell }),
    bobberInWater: true,
    bobberBlock,
    openSky,
    skyBlocker,
    openWater: !openWaterPossible ? false : openWaterUnknown ? null : true,
    waterSurfaceCells: surfaceObserved === 25 ? waterSurfaceCells : null,
  });
}

function formatBobberEnvironmentNote(env: BobberEnvironmentFacts | null): string {
  if (env === null) return "";
  const details: string[] = [];
  if (env.waterSurfaceCells !== null) details.push(`localSurface=${env.waterSurfaceCells}/25`);
  if (env.openSky !== null) {
    details.push(
      env.openSky
        ? "openSky=true"
        : env.skyBlocker !== null
          ? `openSky=false blocked by ${env.skyBlocker}`
          : "openSky=false"
    );
  }
  if (env.openWater !== null) details.push(`openWater5x4x5=${String(env.openWater)}`);
  const posLabel = `(${env.bobberPos.x},${env.bobberPos.y},${env.bobberPos.z})`;
  return details.length > 0
    ? ` (bobber in water @${posLabel}; ${details.join(", ")})`
    : ` (bobber in water @${posLabel})`;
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

const FISHING_DROP_SCAN_RADIUS = 12;
const HIGH_BANK_MIN_DY = 1.5;
const HIGH_BANK_MIN_HORIZONTAL_DIST = 4;

interface ObservedFishingDrop {
  readonly entityId: number;
  readonly item: string;
  readonly count: number | null;
  readonly position: Vec3Point;
  readonly distanceToPlayer: number | null;
}

function countEmptyMainInventorySlots(bot: MinecraftActionBotView): number | null {
  const slots = isRecord(bot.inventory) && Array.isArray(bot.inventory.slots)
    ? (bot.inventory.slots as readonly unknown[])
    : null;
  if (slots === null || slots.length < 45) return null;
  let empty = 0;
  for (let slot = 9; slot <= 44; slot += 1) {
    if (slots[slot] === null || slots[slot] === undefined) empty += 1;
  }
  return empty;
}

function readHeldRodDurabilityUsed(bot: MinecraftActionBotView): number | null {
  const held = bot.heldItem;
  if (!isRecord(held) || held.name !== "fishing_rod") return null;
  return finiteNumber(held.durabilityUsed);
}

function scanFishingDrops(
  bot: MinecraftActionBotView,
  anchors: readonly Vec3Point[]
): Map<number, { readonly entityId: number; readonly position: Vec3Point; readonly stack: { readonly name: string; readonly count: number } | null }> {
  const found = new Map<number, { readonly entityId: number; readonly position: Vec3Point; readonly stack: { readonly name: string; readonly count: number } | null }>();
  for (const anchor of anchors) {
    for (const drop of readNearbyDropEntities(
      bot,
      anchor,
      (pos, center) => distance(pos, center) <= FISHING_DROP_SCAN_RADIUS
    )) {
      if (!found.has(drop.entityId)) found.set(drop.entityId, drop);
    }
  }
  return found;
}

function readNewFishingDrops(
  bot: MinecraftActionBotView,
  anchors: readonly Vec3Point[],
  preExistingIds: ReadonlySet<number>,
  playerPos: Vec3Point | null
): readonly ObservedFishingDrop[] {
  const drops: ObservedFishingDrop[] = [];
  for (const drop of scanFishingDrops(bot, anchors).values()) {
    if (preExistingIds.has(drop.entityId)) continue;
    const dist = playerPos === null ? null : Math.round(distance(playerPos, drop.position) * 10) / 10;
    drops.push(
      Object.freeze({
        entityId: drop.entityId,
        item: drop.stack?.name ?? "item",
        count: drop.stack?.count ?? null,
        position: Object.freeze({
          x: Math.round(drop.position.x * 100) / 100,
          y: Math.round(drop.position.y * 100) / 100,
          z: Math.round(drop.position.z * 100) / 100,
        }),
        distanceToPlayer: dist,
      })
    );
  }
  drops.sort((left, right) => (left.distanceToPlayer ?? Infinity) - (right.distanceToPlayer ?? Infinity));
  return Object.freeze(drops.slice(0, 3));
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
  assertTimeoutBound(request.timeoutMs, MAX_TIMEOUT_MS, "timeoutMs");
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
  let bobberSpawnedAt: number | null = null;
  let bobberEnv: BobberEnvironmentFacts | null = null;
  let castStartedAt = execution.now();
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

  const captureFinalBobberEnv = (): BobberEnvironmentFacts | null => {
    if (bobberEnv !== null) return bobberEnv;
    if (typeof bot.blockAt !== "function") return null;
    const pos = currentBobberPos();
    if (pos === null) return null;
    const contact = inspectBobberContact(bot, pos);
    if (contact.kind === "in_water") {
      bobberEnv = sampleWaterEnvironment(bot, contact.waterCell, contact.bobberBlock);
      return bobberEnv;
    }
    if (contact.kind === "out_of_water") {
      bobberEnv = Object.freeze({
        bobberPos: Object.freeze({ ...contact.pos }),
        bobberInWater: false,
        bobberBlock: contact.block,
        openSky: null,
        skyBlocker: null,
        openWater: null,
        waterSurfaceCells: null,
      });
      return bobberEnv;
    }
    return null;
  };

  const serializeBobberEnv = (env: BobberEnvironmentFacts | null) =>
    env === null
      ? {}
      : {
          bobberPos: env.bobberPos,
          bobberInWater: env.bobberInWater,
          bobberBlock: env.bobberBlock,
          openSky: env.openSky,
          skyBlocker: env.skyBlocker,
          openWater: env.openWater,
          waterSurfaceCells: env.waterSurfaceCells,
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
    | { readonly kind: "not_in_water"; readonly pos: MinecraftBlockPosition; readonly block: string; readonly elapsedMs: number }
    | { readonly kind: "timeout" }
    | { readonly kind: "bobber_lost" }
    | { readonly kind: "cancelled" }
    | { readonly kind: "cast_failed"; readonly error: unknown };

  const waitOutcome = await new Promise<WaitOutcome>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let landingInterval: ReturnType<typeof setInterval> | null = null;
    let prevSamplePos: Vec3Point | null = null;

    const stopLandingProbe = (): void => {
      if (landingInterval !== null) {
        clearInterval(landingInterval);
        landingInterval = null;
      }
    };

    const probeBobberLanding = (): void => {
      if (settled || bobberId === null || bobberEnv !== null) {
        if (bobberEnv !== null) stopLandingProbe();
        return;
      }
      const pos = currentBobberPos();
      if (pos === null) return;
      const nowMs = execution.now();
      const elapsedSinceSpawn = bobberSpawnedAt === null ? 0 : nowMs - bobberSpawnedAt;
      const contact = inspectBobberContact(bot, pos);
      if (contact.kind === "in_water") {
        bobberEnv = sampleWaterEnvironment(bot, contact.waterCell, contact.bobberBlock);
        stopLandingProbe();
        return;
      }
      if (contact.kind === "out_of_water") {
        // Do not trust entity.onGround: prismarine-entity initializes onGround=true for all
        // newly spawned entities and mineflayer never updates it for fishing_bobber projectiles.
        const stationary =
          prevSamplePos !== null &&
          Math.hypot(pos.x - prevSamplePos.x, pos.y - prevSamplePos.y, pos.z - prevSamplePos.z) <=
            LANDING_STATIONARY_EPSILON;
        if (
          contact.groundedSurface &&
          ((stationary && elapsedSinceSpawn >= LANDING_MIN_STATIONARY_MS) ||
            elapsedSinceSpawn >= LANDING_SETTLE_MS)
        ) {
          bobberEnv = Object.freeze({
            bobberPos: Object.freeze({ ...contact.pos }),
            bobberInWater: false,
            bobberBlock: contact.block,
            openSky: null,
            skyBlocker: null,
            openWater: null,
            waterSurfaceCells: null,
          });
          finish({
            kind: "not_in_water",
            pos: contact.pos,
            block: contact.block,
            elapsedMs: Math.max(0, Math.round(nowMs - castStartedAt)),
          });
          return;
        }
      }
      prevSamplePos = pos;
      if (elapsedSinceSpawn >= LANDING_MAX_CHECK_MS) {
        stopLandingProbe();
      }
    };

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
      bobberSpawnedAt = execution.now();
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
      stopLandingProbe();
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
      castStartedAt = execution.now();
      castInvoked = true;
      activateItem(false);
    } catch (error) {
      castInvoked = false;
      finish({ kind: "cast_failed", error });
      return;
    }

    if (!settled) {
      timer = setTimeout(() => finish({ kind: "timeout" }), request.maxWaitMs);
      if (typeof bot.blockAt === "function") {
        landingInterval = setInterval(probeBobberLanding, LANDING_POLL_MS);
      }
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
    const finalEnv = captureFinalBobberEnv();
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
          ...serializeBobberEnv(finalEnv),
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

  if (waitOutcome.kind === "not_in_water") {
    reelIfOut();
    const { pos, block, elapsedMs } = waitOutcome;
    return Object.freeze({
      status: "partial",
      sdkOutcome: "returned",
      observedOutcome: "not_observed",
      stopReason: "bobber_not_in_water",
      expectedEffects,
      observedEffects: Object.freeze([
        readbackEffect(execution, "fishing.result", "self", {
          biteObserved: false,
          biteSignal: null,
          reeled,
          caughtItems: [],
          ...serializeBobberEnv(bobberEnv),
        }),
      ]),
      effectsKnown: true,
      attribution: "not_observed",
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:fishing`]),
      summary: `fishing bobber landed out of water at (${pos.x},${pos.y},${pos.z}) on ${block} and was reeled in after ${elapsedMs}ms`,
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
          ...serializeBobberEnv(bobberEnv),
        }),
      ]),
      effectsKnown: true,
      attribution: "not_observed",
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:fishing`]),
      summary: "fishing bobber disappeared before a bite was observed (line may have snagged or broken)",
    });
  }

  if (waitOutcome.kind === "timeout") {
    const finalEnv = captureFinalBobberEnv();
    reelIfOut();
    const envNote = finalEnv !== null && finalEnv.bobberInWater ? formatBobberEnvironmentNote(finalEnv) : "";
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
          ...serializeBobberEnv(finalEnv),
        }),
      ]),
      effectsKnown: true,
      attribution: "not_observed",
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:fishing`]),
      summary: `fishing cast completed and reeled in after ${request.maxWaitMs}ms with no bite observed${envNote}`,
    });
  }

  // Bite observed: sample bobber environment and nearby drops before reeling in, then check pickup gain.
  const finalEnv = captureFinalBobberEnv();
  const bobberPointBeforeReel = currentBobberPos();
  const playerPosBeforeReel = selfPosition(bot);
  const dropAnchors: Vec3Point[] = [
    ...(playerPosBeforeReel === null ? [] : [playerPosBeforeReel]),
    ...(bobberPointBeforeReel === null ? [] : [bobberPointBeforeReel]),
  ];
  const preReelDropIds = new Set(scanFishingDrops(bot, dropAnchors).keys());
  const rodWearBeforeReel = readHeldRodDurabilityUsed(bot);
  reelIfOut();
  const caughtItems = await waitForPickupDelta(execution, inventoryBefore);
  let emptyInventorySlots: number | null = null;
  let rodDurabilityUsedDelta: number | null = null;
  let nearbyNewDrops: readonly ObservedFishingDrop[] = [];
  let catchText: string;
  if (caughtItems.length > 0) {
    catchText = `caught ${caughtItems.map((entry) => `${entry.item} x${entry.count}`).join(", ")}`;
  } else {
    emptyInventorySlots = countEmptyMainInventorySlots(bot);
    const rodWearAfterReel = readHeldRodDurabilityUsed(bot);
    if (
      rodWearBeforeReel !== null &&
      rodWearAfterReel !== null &&
      rodWearAfterReel > rodWearBeforeReel
    ) {
      rodDurabilityUsedDelta = rodWearAfterReel - rodWearBeforeReel;
    }
    const playerPosAfterReel = selfPosition(bot) ?? playerPosBeforeReel;
    nearbyNewDrops = readNewFishingDrops(bot, dropAnchors, preReelDropIds, playerPosAfterReel);
    const diagnosticsParts: string[] = [];
    if (emptyInventorySlots === 0) {
      diagnosticsParts.push(
        "inventory is full (0 empty slots; only items matching existing partial stacks can enter)"
      );
    }
    if (rodDurabilityUsedDelta !== null) {
      diagnosticsParts.push(`fishing_rod durability -${rodDurabilityUsedDelta} (catch triggered)`);
    }
    if (nearbyNewDrops.length > 0) {
      const formattedDrops = nearbyNewDrops
        .map((drop) => {
          const qty = drop.count === null ? "" : ` x${drop.count}`;
          const distTag = drop.distanceToPlayer === null ? "" : `, ${drop.distanceToPlayer}m away`;
          return `${drop.item}${qty} entityId=${drop.entityId} @(${drop.position.x},${drop.position.y},${drop.position.z}${distTag})`;
        })
        .join(", ");
      diagnosticsParts.push(`nearby new drop(s): ${formattedDrops}`);
    }
    if (playerPosAfterReel !== null && bobberPointBeforeReel !== null) {
      const dy = playerPosAfterReel.y - bobberPointBeforeReel.y;
      const hDist = horizontalDistance(playerPosAfterReel, bobberPointBeforeReel);
      if (dy >= HIGH_BANK_MIN_DY && hDist >= HIGH_BANK_MIN_HORIZONTAL_DIST) {
        diagnosticsParts.push(
          `cast from +${Math.round(dy * 10) / 10}y, ${Math.round(hDist * 10) / 10}m away; catch arc may hit shoreline bank`
        );
      }
    }
    catchText =
      diagnosticsParts.length > 0
        ? `no inventory increase observed within ${PICKUP_SETTLE_MS}ms (${diagnosticsParts.join("; ")})`
        : `no inventory increase observed within ${PICKUP_SETTLE_MS}ms (catch may have landed nearby as a drop or missed)`;
  }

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
        ...(emptyInventorySlots === null ? {} : { emptyInventorySlots }),
        ...(rodDurabilityUsedDelta === null ? {} : { rodDurabilityUsedDelta }),
        ...(nearbyNewDrops.length === 0 ? {} : { nearbyNewDrops }),
        ...serializeBobberEnv(finalEnv),
      }),
    ]),
    effectsKnown: true,
    attribution: "exact_target_effect",
    evidenceRefs: Object.freeze([`readback:${execution.actionId}:fishing`]),
    summary: `fishing bite observed (${waitOutcome.signal}) and reeled in; ${catchText}`,
  });
}
