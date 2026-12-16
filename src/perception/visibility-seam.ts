/**
 * Narrow owner seam for the Host visibility sampler.
 *
 * The seam exposes the current eye pose, the dimension height bounds and one
 * exact-cell block read. It is a package-internal module: the raw bot, the
 * connection and the SDK state never leave `index.ts`. The Host can only
 * schedule; the scanner still reads whatever pose is current when it starts.
 */

import { Vec3 } from "vec3";

import type {
  MinecraftVisibilityBlockSample,
  MinecraftVisibilityBounds,
  MinecraftVisibilityPose,
  MinecraftVisibilityScope,
  MinecraftVisibilityShape,
  MinecraftVisibilityVec3,
} from "./visibility.ts";
import { readMountedVehicle, type MinecraftSnapshotBotView } from "./snapshot.ts";
import type { MinecraftEntityCandidate } from "./entity-visibility.ts";
import type {
  MinecraftPerceptionLoadedColumn,
  MinecraftPerceptionWorldEventHandlers,
  MinecraftPerceptionWorldSource,
} from "./perception-worker-host.ts";
import type { MinecraftSoundSignal } from "./sound.ts";

export interface MinecraftVisibilityOwnerPose extends MinecraftVisibilityPose {
  /** `null` when the SDK has not exposed the dimension height bounds. */
  readonly bounds: MinecraftVisibilityBounds | null;
  readonly capturedAt: number;
  readonly scope: MinecraftVisibilityScope;
}

/** The snapshot view plus the two SDK fields the scanner needs. */
export interface MinecraftVisibilityBotView extends MinecraftSnapshotBotView {
  readonly game?: unknown;
  readonly entities?: unknown;
  readonly registry?: unknown;
  blockAt?(
    position: MinecraftVisibilityVec3,
    extraInfos?: boolean
  ): unknown;
}

export interface MinecraftVisibilityEntitySnapshot {
  readonly candidates: readonly MinecraftEntityCandidate[];
  /** True when the owner bounded the synchronized entity read. */
  readonly truncated: boolean;
}

export const MAX_VISIBILITY_ENTITY_CANDIDATES = 256;

export interface MinecraftVisibilityOwnerSeam {
  /** Current pose when the owner is online; `null` otherwise. */
  readPose(): MinecraftVisibilityOwnerPose | null;
  /** Bounded synchronized entity candidates, nearest first. */
  readEntities(): MinecraftVisibilityEntitySnapshot;
  /** Current leash links for this connection, with display labels for holders. */
  readLeashState?(): {
    readonly selfEntityId: number | null;
    readonly holders: ReadonlyMap<number, number>;
    readonly holderTarget: (holderEntityId: number) => string;
  };
  /** One exact-cell read; never scans and never writes. */
  readBlock(position: MinecraftVisibilityVec3): MinecraftVisibilityBlockSample;
  /** Optional world-chunk source for off-thread PerceptionWorker mirroring. */
  readWorldSource?(): MinecraftPerceptionWorldSource | null;
  /** Wakes the Host after the SDK reports a body/look update. */
  subscribePose(listener: () => void): () => void;
  /** Normalized protocol sound signals from the live connection. */
  subscribeSound(listener: (signal: MinecraftSoundSignal) => void): () => void;
}

const seams = new WeakMap<object, MinecraftVisibilityOwnerSeam>();

export function attachMinecraftVisibilitySeam(
  owner: object,
  seam: MinecraftVisibilityOwnerSeam
): void {
  seams.set(owner, seam);
}

export function readMinecraftVisibilitySeam(
  owner: object
): MinecraftVisibilityOwnerSeam | undefined {
  return seams.get(owner);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function safeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function positiveInteger(value: unknown): value is number {
  return safeInteger(value) && value > 0;
}

function callable(value: unknown): value is () => unknown {
  return typeof value === "function";
}

function positionOf(value: unknown): MinecraftVisibilityVec3 | null {
  if (!isRecord(value)) return null;
  if (!finite(value.x) || !finite(value.y) || !finite(value.z)) return null;
  return { x: value.x, y: value.y, z: value.z };
}

function heightOf(value: Record<string, unknown>, fallback: unknown): number | null {
  const direct = value.height;
  if (finite(direct) && direct > 0) return direct;
  const fromData = isRecord(fallback) ? fallback : null;
  return finite(fromData?.height) && (fromData.height as number) > 0
    ? (fromData.height as number)
    : null;
}

/**
 * Reduces the SDK's synchronized entity map to bounded candidates. Invalid,
 * self and unreadable entries are dropped; the result is nearest-first when
 * the eye is known. No unsynchronized entity is invented.
 */
export function readMinecraftVisibilityEntities(
  bot: MinecraftVisibilityBotView | null,
  observedAt: number
): MinecraftVisibilityEntitySnapshot {
  if (bot === null) return { candidates: [], truncated: false };
  const entities = isRecord(bot.entities) ? bot.entities : null;
  if (entities === null) return { candidates: [], truncated: false };
  const self = isRecord(bot.entity) ? bot.entity : null;
  const selfId = finite(self?.id) && Number.isInteger(self?.id) ? (self?.id as number) : null;
  const eye = readMinecraftVisibilityPose(bot)?.eye ?? null;
  const registry = isRecord(bot.registry) ? bot.registry : null;
  const byName = isRecord(registry?.entitiesByName)
    ? registry.entitiesByName
    : null;
  const candidates: MinecraftEntityCandidate[] = [];
  for (const raw of Object.values(entities)) {
    if (raw === self) continue;
    const entity = isRecord(raw) ? raw : null;
    if (entity === null || entity.isValid === false) continue;
    const id = finite(entity.id) && Number.isInteger(entity.id) ? entity.id : null;
    if (id === null || id <= 0 || id === selfId) continue;
    const position = positionOf(entity.position);
    if (position === null) continue;
    const name =
      typeof entity.name === "string" && entity.name.length > 0
        ? entity.name
        : null;
    if (name === null) continue;
    const type =
      typeof entity.type === "string" && entity.type.length > 0
        ? entity.type
        : null;
    let item: MinecraftEntityCandidate["item"];
    try {
      const getDroppedItem = entity.getDroppedItem;
      const stack = callable(getDroppedItem) ? getDroppedItem.call(entity) : null;
      if (isRecord(stack)) {
        const { name: itemName, count } = stack;
        if (typeof itemName === "string" && itemName.length > 0 && finite(count) && count > 0) {
          item = Object.freeze({ name: itemName, count: Math.trunc(count) });
        }
      }
    } catch {
      // Stack metadata can be unavailable even while the entity is synchronized.
    }
    candidates.push({
      entityId: id,
      name,
      type,
      position,
      height: heightOf(entity, isRecord(byName?.[name]) ? byName[name] : null),
      observedAt,
      ...(item === undefined ? {} : { item }),
    });
  }
  const distanceOf = (candidate: MinecraftEntityCandidate): number =>
    eye === null
      ? 0
      : Math.hypot(
          candidate.position.x - eye.x,
          candidate.position.y - eye.y,
          candidate.position.z - eye.z
        );
  candidates.sort(
    (left, right) =>
      distanceOf(left) - distanceOf(right) || left.entityId - right.entityId
  );
  return {
    candidates: Object.freeze(
      candidates.slice(0, MAX_VISIBILITY_ENTITY_CANDIDATES)
    ),
    truncated: candidates.length > MAX_VISIBILITY_ENTITY_CANDIDATES,
  };
}

export function readMinecraftVisibilityPose(
  bot: MinecraftVisibilityBotView
): Pick<MinecraftVisibilityOwnerPose, "eye" | "yaw" | "pitch" | "bounds"> | null {
  const entity = isRecord(bot.entity) ? bot.entity : null;
  if (entity === null) return null;
  const mountedPosition = readMountedVehicle(bot)?.position ?? null;
  const position = mountedPosition ?? (isRecord(entity.position) ? entity.position : null);
  if (
    position === null ||
    !finite(position.x) ||
    !finite(position.y) ||
    !finite(position.z) ||
    !finite(entity.yaw) ||
    !finite(entity.pitch) ||
    !finite(entity.eyeHeight) ||
    entity.eyeHeight < 0
  ) {
    return null;
  }
  const game = isRecord(bot.game) ? bot.game : null;
  const rawMinY = game?.minY;
  const rawHeight = game?.height;
  const minY = safeInteger(rawMinY) ? rawMinY : null;
  const height = positiveInteger(rawHeight) ? rawHeight : null;
  return {
    eye: {
      x: position.x,
      y: position.y + entity.eyeHeight,
      z: position.z,
    },
    yaw: entity.yaw,
    pitch: entity.pitch,
    bounds: minY === null || height === null ? null : { minY, height },
  };
}

function normalizeProperties(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const properties: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string") properties[key] = raw;
    else if (typeof raw === "number" || typeof raw === "boolean") {
      properties[key] = String(raw);
    } else {
      return null;
    }
  }
  return properties;
}

function readShapes(value: unknown): readonly MinecraftVisibilityShape[] | null {
  if (!Array.isArray(value)) return null;
  const shapes: MinecraftVisibilityShape[] = [];
  for (const raw of value) {
    if (!Array.isArray(raw) || raw.length !== 6) return null;
    const [a, b, c, d, e, f] = raw;
    if (
      !finite(a) ||
      !finite(b) ||
      !finite(c) ||
      !finite(d) ||
      !finite(e) ||
      !finite(f)
    ) {
      return null;
    }
    shapes.push([a, b, c, d, e, f]);
  }
  return shapes;
}

function normalizeBiomeName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const bare = raw.trim().toLowerCase().replace(/^minecraft:/, "");
  return bare.length > 0 ? bare : null;
}

function readBlockBiome(
  bot: MinecraftVisibilityBotView,
  block: Record<string, unknown>
): string | null {
  const raw = block.biome;
  if (typeof raw === "string") return normalizeBiomeName(raw);
  if (isRecord(raw)) {
    const direct = normalizeBiomeName(raw.name);
    if (direct !== null) return direct;
    if (typeof raw.id === "number" && Number.isInteger(raw.id)) {
      return resolveBiomeById(bot, raw.id);
    }
    return null;
  }
  if (typeof raw === "number" && Number.isInteger(raw)) {
    return resolveBiomeById(bot, raw);
  }
  return null;
}

function resolveBiomeById(bot: MinecraftVisibilityBotView, id: number): string | null {
  const registry = isRecord(bot.registry) ? bot.registry : null;
  const biomes = registry?.biomes;
  let entry: Record<string, unknown> | null = null;
  if (Array.isArray(biomes)) {
    const candidate: unknown = biomes[id];
    entry = isRecord(candidate) ? candidate : null;
  } else if (isRecord(biomes)) {
    const candidate: unknown = biomes[id] ?? biomes[String(id)];
    entry = isRecord(candidate) ? candidate : null;
  }
  return normalizeBiomeName(entry?.name);
}

/**
 * Converts one Mineflayer block view into the scanner's evidence shape. A
 * missing block is `not_loaded`; a missing name or unreadable transport is
 * `unknown`. Collision shapes are read from the locked 1.20.1 state data.
 */
export function readMinecraftVisibilityBlock(
  bot: MinecraftVisibilityBotView | null,
  position: MinecraftVisibilityVec3,
  observedAt: number
): MinecraftVisibilityBlockSample {
  if (bot === null || typeof bot.blockAt !== "function") {
    return { status: "unknown", diagnostic: "the transport does not expose bot.blockAt" };
  }
  try {
    const block: unknown = bot.blockAt(
      new Vec3(position.x, position.y, position.z),
      false
    );
    if (block === null || block === undefined) return { status: "not_loaded" };
    if (!isRecord(block) || typeof block.name !== "string" || block.name.length === 0) {
      return { status: "unknown", diagnostic: "the block view has no readable name" };
    }
    const stateId = finite(block.stateId) ? block.stateId : null;
    let properties: Record<string, string> | null = null;
    if (callable(block.getProperties)) {
      try {
        properties = normalizeProperties(block.getProperties());
      } catch {
        properties = null;
      }
    }
    const biome = readBlockBiome(bot, block);
    return {
      status: "observed",
      name: block.name,
      stateId,
      properties,
      shapes: readShapes(block.shapes),
      ...(biome === null ? {} : { biome }),
      observedAt,
    };
  } catch (error) {
    return {
      status: "unknown",
      diagnostic:
        error instanceof Error
          ? `${error.name}: ${error.message}`.slice(0, 512)
          : "block read failed",
    };
  }
}

interface BotWorldSyncLike {
  getColumns?(): unknown;
  getColumn?(chunkX: number, chunkZ: number): unknown;
}

interface BotEventEmitterLike {
  readonly world?: unknown;
  readonly registry?: unknown;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
}

const worldSourceCache = new WeakMap<object, MinecraftPerceptionWorldSource>();

/**
 * Returns a stable, per-bot `MinecraftPerceptionWorldSource` backed by
 * Mineflayer's `bot.world` (`WorldSync`) and `bot.registry`, or `null` when
 * the transport does not expose chunk columns (e.g. lightweight mock bots).
 */
export function getBotPerceptionWorldSource(
  bot: unknown
): MinecraftPerceptionWorldSource | null {
  if (!isRecord(bot)) return null;
  const cached = worldSourceCache.get(bot);
  if (cached !== undefined) return cached;

  const emitter = bot as BotEventEmitterLike;
  const world = isRecord(emitter.world) ? (emitter.world as BotWorldSyncLike) : null;
  if (
    world === null ||
    typeof world.getColumns !== "function" ||
    typeof world.getColumn !== "function" ||
    !isRecord(emitter.registry) ||
    emitter.registry.blocksByStateId === undefined
  ) {
    return null;
  }

  const registry = emitter.registry;
  const source: MinecraftPerceptionWorldSource = {
    registry,
    getLoadedColumns(): readonly MinecraftPerceptionLoadedColumn[] {
      const raw = world.getColumns?.();
      if (!Array.isArray(raw)) return [];
      const columns: MinecraftPerceptionLoadedColumn[] = [];
      for (const item of raw) {
        if (!isRecord(item)) continue;
        const cx = Number(item.chunkX);
        const cz = Number(item.chunkZ);
        if (!Number.isInteger(cx) || !Number.isInteger(cz)) continue;
        if (item.column === null || item.column === undefined) continue;
        columns.push({ cx, cz, column: item.column });
      }
      return columns;
    },
    subscribeWorldEvents(
      handlers: MinecraftPerceptionWorldEventHandlers
    ): () => void {
      if (typeof emitter.on !== "function") return () => undefined;

      const onChunkLoad = (corner: unknown) => {
        if (!isRecord(corner)) return;
        const x = corner.x;
        const z = corner.z;
        if (typeof x !== "number" || typeof z !== "number") return;
        const cx = Math.floor(x) >> 4;
        const cz = Math.floor(z) >> 4;
        const column = world.getColumn?.(cx, cz);
        if (column !== null && column !== undefined) {
          handlers.onChunkLoad(cx, cz, column);
        }
      };

      const onChunkUnload = (corner: unknown) => {
        if (!isRecord(corner)) return;
        const x = corner.x;
        const z = corner.z;
        if (typeof x !== "number" || typeof z !== "number") return;
        const cx = Math.floor(x) >> 4;
        const cz = Math.floor(z) >> 4;
        handlers.onChunkUnload(cx, cz);
      };

      const onBlockUpdate = (_oldBlock: unknown, newBlock: unknown) => {
        if (!isRecord(newBlock)) return;
        const pos = positionOf(newBlock.position);
        const stateId = newBlock.stateId;
        if (pos === null || typeof stateId !== "number" || !Number.isInteger(stateId)) {
          return;
        }
        handlers.onBlockUpdate(
          Math.floor(pos.x),
          Math.floor(pos.y),
          Math.floor(pos.z),
          stateId
        );
      };

      emitter.on("chunkColumnLoad", onChunkLoad);
      emitter.on("chunkColumnUnload", onChunkUnload);
      emitter.on("blockUpdate", onBlockUpdate);

      return () => {
        const detach = emitter.removeListener ?? emitter.off;
        if (typeof detach === "function") {
          detach.call(emitter, "chunkColumnLoad", onChunkLoad);
          detach.call(emitter, "chunkColumnUnload", onChunkUnload);
          detach.call(emitter, "blockUpdate", onBlockUpdate);
        }
      };
    },
  };

  worldSourceCache.set(bot, source);
  return source;
}
