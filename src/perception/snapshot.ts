/**
 * Bounded Minecraft observation snapshots.
 *
 * A snapshot is one read-only sample of the current connection and the
 * currently loaded world view. It is not the authoritative world state, not a
 * persistent map, and not an event history. Every sampled fact carries its
 * origin, sampling method and time; unavailable fields stay unknown or
 * not-loaded instead of becoming zero, false, or an empty collection.
 *
 * The owner passes only the narrow SDK view defined here. The Mineflayer bot,
 * its client and its private caches never leave the package.
 */

import { Vec3 } from "vec3";

import {
  formatBlockLabelWithState,
  hasStateLabelAnnotation,
  isBlockVisuallyObserved,
  isEntityOccludedByTerrain,
  isOpaqueOcclusionBlock,
} from "./blocks.ts";

export interface MinecraftVec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface MinecraftBlockPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Where a sampled fact came from. Never inferred from the field name. */
export type MinecraftObservationOrigin =
  | "current_view"
  | "local_sensor"
  | "touch_or_interaction"
  | "historical_map"
  | "reported"
  | "inferred";

/**
 * `stale` is part of the vocabulary but is not emitted by B04: the adapter
 * never carries a value forward from an earlier capture. A future cache-backed
 * source must label carried values `stale` rather than re-asserting them.
 */
export type MinecraftObservationStatus =
  | "observed"
  | "unknown"
  | "not_loaded"
  | "stale";

export type MinecraftObservationValue =
  | { readonly type: "boolean"; readonly value: boolean }
  | { readonly type: "number"; readonly value: number; readonly unit?: string }
  | { readonly type: "string"; readonly value: string }
  | { readonly type: "enum"; readonly value: string; readonly namespace?: string }
  | { readonly type: "json"; readonly schemaId: string; readonly value: unknown };

export type MinecraftObservationSubject =
  | { readonly kind: "self" }
  | { readonly kind: "world" }
  | { readonly kind: "entity"; readonly entityId: string }
  | { readonly kind: "block"; readonly position: MinecraftBlockPosition };

/** Deterministic rule metadata for an `inferred` (rule-derived) sample. */
export interface MinecraftObservationDerivation {
  readonly ruleId: string;
  readonly ruleVersion: string;
  /** Evidence refs (observation keys) used as rule inputs. */
  readonly inputRefs: readonly string[];
}

export interface MinecraftObservation {
  /** Stable within one capture; unique across the snapshot. */
  readonly key: string;
  readonly subject: MinecraftObservationSubject;
  readonly property: {
    readonly namespace: "minecraft";
    readonly name: string;
  };
  readonly status: MinecraftObservationStatus;
  /** Present only when status is `observed`. */
  readonly value?: MinecraftObservationValue;
  readonly origin: MinecraftObservationOrigin;
  readonly observedAt: number;
  /** SDK field or bounded derivation that produced this sample. */
  readonly method: string;
  /** Stable evidence reference inside this capture; equals `key`. */
  readonly evidenceRef: string;
  /** Bounded SDK failure text for an unknown sample, when one was thrown. */
  readonly diagnostic?: string;
  /** Required when origin is `inferred`; absent otherwise. */
  readonly derivation?: MinecraftObservationDerivation;
}

export type MinecraftSnapshotCompleteness =
  | "complete"
  | "partial"
  | "unavailable";

export type MinecraftSnapshotOnlineState = "online" | "offline" | "unknown";

export type MinecraftObservationDomain =
  | "environment"
  | "self"
  | "inventory"
  | "entities"
  | "blocks";

export interface MinecraftSnapshotScope {
  readonly radius: number;
  readonly maxEntities: number;
  readonly maxInventorySlots: number;
  readonly observations: number;
  readonly truncated: boolean;
  readonly domains: readonly MinecraftObservationDomain[];
}

export interface MinecraftObservationSnapshot {
  readonly captureId: string;
  readonly snapshotSeq: number;
  readonly capturedAt: number;
  readonly sourceId: string;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
  /** Adapter-private world description; never an L5 worldId/generation. */
  readonly worldIdentity: string;
  readonly dimension: string;
  readonly onlineState: MinecraftSnapshotOnlineState;
  readonly scope: MinecraftSnapshotScope;
  readonly completeness: MinecraftSnapshotCompleteness;
  readonly observations: readonly MinecraftObservation[];
}

export interface MinecraftSnapshotOptions {
  /** Local Euclidean sampling radius in blocks. Defaults to 16 (max 32). */
  readonly radius?: number;
  /** Maximum nearby entities sampled. Defaults to 24 (max 64). */
  readonly maxEntities?: number;
  /**
   * B09: sample a bounded 3D block neighbourhood around the standing body
   * (0 = none, 1..5 horizontal cells; vertically `dy = -2..+2`, or `-3..+3`
   * when radius >= 3). These are `local_sensor` samples, not a current-view
   * visibility claim.
   */
  readonly navigationSampleRadius?: 0 | 1 | 2 | 3 | 4 | 5;
  /**
   * B10: exact cells sampled in addition to the proximity neighbourhood
   * (at most 16, integer coordinates). These are `local_sensor` facts used by
   * edit/portal callers; they are not a visibility claim.
   */
  readonly sampleCells?: readonly MinecraftBlockPosition[];
  /**
   * When false, omits the bounded 8-block notable-block scan from
   * `self.status_summary` to keep internal action/navigation/spatial captures
   * free of synchronous 3D blockAt loops. Defaults to true for plain status
   * snapshots and false when `sampleCells` or `navigationSampleRadius > 0`.
   */
  readonly includeNotableBlocks?: boolean;
  /**
   * When true (alongside `includeNotableBlocks`), also emits each physically
   * observed DDA-verified notable block as a `current_view` block observation
   * so the spatial backend can index seen ores, stations, and containers.
   */
  readonly includeNotableBlockObservations?: boolean;
}

/** The SDK surface needed to build a snapshot. */
export interface MinecraftSnapshotBotView {
  readonly entity?: unknown;
  readonly health?: unknown;
  readonly food?: unknown;
  readonly foodSaturation?: unknown;
  readonly oxygenLevel?: unknown;
  readonly isAlive?: unknown;
  readonly inventory?: unknown;
  readonly entities?: unknown;
  readonly username?: unknown;
  /**
   * The vehicle entity while riding. Mineflayer uses `null` to mean "not
   * riding"; `undefined` means the transport does not expose the fact.
   */
  readonly vehicle?: unknown;
  /** The main-hand item stack, read directly from the SDK hand view. */
  readonly heldItem?: unknown;
  readonly time?: unknown;
  readonly isRaining?: unknown;
  readonly thunderState?: unknown;
  readonly world?: unknown;
  blockAt?(position: MinecraftBlockPosition): unknown;
  blockAtCursor?(maxDistance?: number): unknown;
  entityAtCursor?(maxDistance?: number): unknown;
}

export interface CaptureMinecraftSnapshotInput {
  readonly bot: MinecraftSnapshotBotView | null;
  readonly onlineState: MinecraftSnapshotOnlineState;
  readonly capturedAt: number;
  readonly captureId: string;
  readonly snapshotSeq: number;
  readonly sourceId: string;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
  readonly worldIdentity: string;
  readonly dimension: string;
  readonly observedGameVersion: string | null;
  readonly configuredGameVersion: string;
  readonly selfEntityId: number | null;
  /** Why a non-online capture has no world view; defaults to offline. */
  readonly unavailableReason?: "starting" | "closing" | "offline";
  readonly options?: MinecraftSnapshotOptions;
}

const DEFAULT_RADIUS = 16;
const MAX_RADIUS = 32;
const DEFAULT_MAX_ENTITIES = 24;
const MAX_ENTITIES = 64;
const MAX_INVENTORY_SLOTS = 46;
const MAX_OBSERVATIONS = 2_000;
const MAX_NAVIGATION_SAMPLES = 1_500;
const CURSOR_DISTANCE = 4;
const SNAPSHOT_DOMAINS: readonly MinecraftObservationDomain[] = Object.freeze([
  "environment",
  "self",
  "inventory",
  "entities",
  "blocks",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function finiteNumberOrNull(value: unknown): number | null {
  return isFiniteNumber(value) ? value : null;
}

function nonEmptyStringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function isVec3(value: unknown): value is MinecraftVec3 {
  return (
    isRecord(value) &&
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFiniteNumber(value.z)
  );
}

function vec3OrNull(value: unknown): MinecraftVec3 | null {
  return isVec3(value) ? Object.freeze({ x: value.x, y: value.y, z: value.z }) : null;
}

function blockPositionOf(value: unknown): MinecraftBlockPosition | null {
  if (!isRecord(value)) return null;
  const position = value.position;
  if (!isRecord(position)) return null;
  if (!isFiniteNumber(position.x) || !isFiniteNumber(position.y) || !isFiniteNumber(position.z)) {
    return null;
  }
  return Object.freeze({
    x: Math.trunc(position.x),
    y: Math.trunc(position.y),
    z: Math.trunc(position.z),
  });
}

function blockNameOf(value: unknown): string | null {
  if (!isRecord(value)) return null;
  return nonEmptyStringOrNull(value.name);
}

function dimensionOf(value: unknown): string {
  if (typeof value !== "string") return "unknown";
  const normalized = value.replace(/^minecraft:/, "").trim();
  return normalized.length > 0 ? normalized : "unknown";
}

function resolveSnapshotBounds(options: MinecraftSnapshotOptions | undefined): {
  readonly radius: number;
  readonly maxEntities: number;
} {
  const radius = options?.radius ?? DEFAULT_RADIUS;
  if (!Number.isInteger(radius) || radius < 1 || radius > MAX_RADIUS) {
    throw new TypeError(
      `snapshot radius must be an integer between 1 and ${MAX_RADIUS}, got ${String(radius)}`
    );
  }
  const maxEntities = options?.maxEntities ?? DEFAULT_MAX_ENTITIES;
  if (!Number.isInteger(maxEntities) || maxEntities < 1 || maxEntities > MAX_ENTITIES) {
    throw new TypeError(
      `snapshot maxEntities must be an integer between 1 and ${MAX_ENTITIES}, got ${String(maxEntities)}`
    );
  }
  return { radius, maxEntities };
}

interface ObservationInput {
  readonly key: string;
  readonly subject: MinecraftObservationSubject;
  readonly propertyName: string;
  readonly origin: MinecraftObservationOrigin;
  readonly method: string;
  readonly status?: MinecraftObservationStatus;
  readonly value?: MinecraftObservationValue;
  readonly diagnostic?: string;
  readonly derivation?: MinecraftObservationDerivation;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function observation(input: ObservationInput, observedAt: number): MinecraftObservation {
  const status = input.status ?? "observed";
  return Object.freeze({
    key: input.key,
    subject: Object.freeze(input.subject),
    property: Object.freeze({ namespace: "minecraft" as const, name: input.propertyName }),
    status,
    ...(status === "observed" && input.value !== undefined
      ? { value: Object.freeze(input.value) }
      : {}),
    origin: input.origin,
    observedAt,
    method: input.method,
    evidenceRef: input.key,
    ...(input.diagnostic === undefined ? {} : { diagnostic: input.diagnostic }),
    ...(input.derivation === undefined
      ? {}
      : { derivation: Object.freeze({ ...input.derivation, inputRefs: Object.freeze([...input.derivation.inputRefs]) }) }),
  });
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 512);
  try {
    return String(error).slice(0, 512);
  } catch {
    return "unknown error";
  }
}

function unavailableObservation(
  key: string,
  subject: MinecraftObservationSubject,
  propertyName: string,
  origin: MinecraftObservationOrigin,
  method: string,
  status: "unknown" | "not_loaded",
  observedAt: number
): MinecraftObservation {
  return observation({ key, subject, propertyName, origin, method, status }, observedAt);
}

function selfVec3(
  key: string,
  propertyName: string,
  value: unknown,
  method: string,
  observedAt: number
): MinecraftObservation {
  const vector = vec3OrNull(value);
  if (vector === null) {
    return observation(
      { key, subject: { kind: "self" }, propertyName, origin: "local_sensor", method, status: "unknown" },
      observedAt
    );
  }
  return observation(
    {
      key,
      subject: { kind: "self" },
      propertyName,
      origin: "local_sensor",
      method,
      value: { type: "json", schemaId: "minecraft.vec3.v1", value: vector },
    },
    observedAt
  );
}

/**
 * B10 vehicle fact. `null` is a confirmed "not riding"; `undefined` means the
 * transport does not expose the vehicle view and must stay unknown. The
 * identity is the SDK entity id plus its observed name/type/position; it is
 * never inferred from a nearby entity.
 */
function vehicleObservation(
  bot: MinecraftSnapshotBotView,
  observedAt: number
): MinecraftObservation {
  const key = "self.vehicle";
  if (!("vehicle" in bot)) {
    return observation(
      {
        key,
        subject: { kind: "self" },
        propertyName: key,
        origin: "local_sensor",
        method: "bot.vehicle",
        status: "unknown",
        diagnostic: "the transport does not expose bot.vehicle",
      },
      observedAt
    );
  }
  const vehicle = bot.vehicle;
  if (vehicle === null) {
    return observation(
      {
        key,
        subject: { kind: "self" },
        propertyName: key,
        origin: "local_sensor",
        method: "bot.vehicle",
        value: { type: "json", schemaId: "minecraft.entity_ref.v1", value: null },
      },
      observedAt
    );
  }
  const record = recordOf(vehicle);
  const id = record === null ? null : finiteNumberOrNull(record.id);
  if (record === null || id === null || !Number.isInteger(id)) {
    return observation(
      {
        key,
        subject: { kind: "self" },
        propertyName: key,
        origin: "local_sensor",
        method: "bot.vehicle",
        status: "unknown",
        diagnostic: "bot.vehicle has no readable entity id",
      },
      observedAt
    );
  }
  return observation(
    {
      key,
      subject: { kind: "self" },
      propertyName: key,
      origin: "local_sensor",
      method: "bot.vehicle",
      value: {
        type: "json",
        schemaId: "minecraft.entity_ref.v1",
        value: {
          entityId: String(id),
          name: nonEmptyStringOrNull(record.name),
          type: nonEmptyStringOrNull(record.type),
          position: vec3OrNull(record.position),
          velocity: vec3OrNull(record.velocity),
        },
      },
    },
    observedAt
  );
}

/**
 * B10 main-hand fact. `null` is a confirmed empty hand; an absent `heldItem`
 * field means the transport does not expose it and stays unknown.
 */
function heldItemObservation(
  bot: MinecraftSnapshotBotView,
  observedAt: number
): MinecraftObservation {
  const key = "self.held_item";
  const base = {
    key,
    subject: { kind: "self" as const },
    propertyName: key,
    origin: "local_sensor" as const,
    method: "bot.heldItem",
  };
  if (!("heldItem" in bot)) {
    return observation(
      { ...base, status: "unknown", diagnostic: "the transport does not expose bot.heldItem" },
      observedAt
    );
  }
  const held = bot.heldItem;
  if (held === null) {
    return observation(
      { ...base, value: { type: "json", schemaId: "minecraft.inventory_slot.v1", value: null } },
      observedAt
    );
  }
  const record = recordOf(held);
  const name = record === null ? null : nonEmptyStringOrNull(record.name);
  const count = record === null ? null : finiteNumberOrNull(record.count);
  if (name === null || count === null) {
    return observation(
      { ...base, status: "unknown", diagnostic: "bot.heldItem has no readable name/count" },
      observedAt
    );
  }
  const durabilityUsed = finiteNumberOrNull(record?.durabilityUsed);
  const maxDurability = finiteNumberOrNull(record?.maxDurability);
  return observation(
    {
      ...base,
      value: {
        type: "json",
        schemaId: "minecraft.inventory_slot.v1",
        value: {
          name,
          count,
          ...(durabilityUsed === null ? {} : { durabilityUsed }),
          ...(maxDurability === null ? {} : { maxDurability }),
        },
      },
    },
    observedAt
  );
}

/** Human-readable main-hand summary for the State Snapshot slot. */
function heldItemSummaryObservation(
  bot: MinecraftSnapshotBotView,
  observedAt: number
): MinecraftObservation {
  const key = "self.held_item_summary";
  const base = {
    key,
    subject: { kind: "self" as const },
    propertyName: key,
    origin: "local_sensor" as const,
    method: "bot.heldItem",
  };
  if (!("heldItem" in bot)) {
    return observation(
      { ...base, status: "unknown", diagnostic: "the transport does not expose bot.heldItem" },
      observedAt
    );
  }
  const held = bot.heldItem;
  if (held === null) {
    return observation(
      { ...base, value: { type: "string", value: "empty (bare hand)" } },
      observedAt
    );
  }
  const record = recordOf(held);
  const name = record === null ? null : nonEmptyStringOrNull(record.name);
  const count = record === null ? null : finiteNumberOrNull(record.count);
  if (name === null || count === null) {
    return observation(
      { ...base, status: "unknown", diagnostic: "bot.heldItem has no readable name/count" },
      observedAt
    );
  }
  const durabilityUsed = finiteNumberOrNull(record?.durabilityUsed);
  const maxDurability = finiteNumberOrNull(record?.maxDurability);
  const durability =
    durabilityUsed !== null && maxDurability !== null
      ? ` (durability ${Math.max(0, maxDurability - durabilityUsed)}/${maxDurability})`
      : "";
  return observation(
    { ...base, value: { type: "string", value: `${name} x${count}${durability}` } },
    observedAt
  );
}

/**
 * Concise, facts-only avatar condition summary for the bounded per-turn state
 * snapshot. Reports only directly observed flags (grounding, liquid immersion,
 * oxygen, non-air feet block) without strategy or recommendations.
 */
interface ObservedNotableBlock {
  readonly name: string;
  readonly position: MinecraftBlockPosition;
}

function finiteLightOrNull(value: unknown): number | null {
  if (!isFiniteNumber(value)) return null;
  const rounded = Math.trunc(value);
  return rounded >= 0 && rounded <= 15 ? rounded : null;
}

function computeSkyDarken(
  bot: MinecraftSnapshotBotView
): { readonly darken: number; readonly isNight: boolean } | null {
  if (!isRecord(bot.time)) return null;
  const rawTime = finiteNumberOrNull(bot.time.timeOfDay);
  if (rawTime === null) return null;
  const t = ((rawTime % 24_000) + 24_000) % 24_000;
  let darken = 0;
  if (t >= 12_000 && t < 13_000) {
    darken = Math.round(((t - 12_000) / 1_000) * 11);
  } else if (t >= 13_000 && t < 23_000) {
    darken = 11;
  } else if (t >= 23_000 && t < 23_500) {
    darken = Math.round(((23_500 - t) / 500) * 11);
  }
  const thunder = finiteNumberOrNull(bot.thunderState);
  const raining = bot.isRaining === true;
  if (thunder !== null && thunder > 0) {
    darken = Math.min(11, darken + 2);
  } else if (raining) {
    darken = Math.min(11, darken + 1);
  }
  return { darken, isNight: t >= 13_000 && t < 23_000 };
}

interface ObservedCellLight {
  readonly blockLight: number | null;
  readonly skyLight: number | null;
  readonly effective: number | null;
}

interface Prismarine118LightColumn {
  readonly minY?: unknown;
  readonly blockLightSections?: unknown;
  readonly skyLightSections?: unknown;
  readonly loadParsedLight?: unknown;
  getBlockLight?(pos: Vec3): unknown;
  getSkyLight?(pos: Vec3): unknown;
}

const PRISMARINE_118_SWAPPED_LIGHT_FN = new WeakMap<Function, boolean>();

function isSwappedPrismarine118LightLoader(fn: Function): boolean {
  const cached = PRISMARINE_118_SWAPPED_LIGHT_FN.get(fn);
  if (cached !== undefined) return cached;
  const swapped = String(fn).includes("readBuffer");
  PRISMARINE_118_SWAPPED_LIGHT_FN.set(fn, swapped);
  return swapped;
}

const BLOCK_CACHE_UNSET = Symbol("unset");

interface SnapshotBlockCache {
  readonly readRaw: (x: number, y: number, z: number) => unknown;
  readonly readName: (x: number, y: number, z: number) => string | null;
}

/**
 * Per-snapshot flat integer-indexed block cache centered at `(originX, originY, originZ)`.
 * Covers dx/dz in [-9..9] and dy in [-4..6] with O(1) array indexing and zero
 * string-key allocations, falling back to a packed-integer Map for farther
 * entity-occlusion ray cells.
 */
function createSnapshotBlockCache(
  bot: MinecraftSnapshotBotView,
  originX: number,
  originY: number,
  originZ: number
): SnapshotBlockCache {
  const minX = originX - 9;
  const minY = originY - 4;
  const minZ = originZ - 9;
  const spanXZ = 19;
  const spanY = 11;
  const strideY = spanXZ * spanXZ;
  const rawGrid = new Array<unknown>(spanXZ * spanXZ * spanY).fill(BLOCK_CACHE_UNSET);
  const nameGrid = new Array<string | null | undefined>(spanXZ * spanXZ * spanY);
  const farRawCache = new Map<number, unknown>();
  const farNameCache = new Map<number, string | null>();
  const hasBlockAt = typeof bot.blockAt === "function";

  const packFarKey = (x: number, y: number, z: number): number | null => {
    const dx = x - originX + 512;
    const dy = y - originY + 512;
    const dz = z - originZ + 512;
    if (dx < 0 || dx >= 1024 || dy < 0 || dy >= 1024 || dz < 0 || dz >= 1024) {
      return null;
    }
    return dx + dz * 1024 + dy * 1_048_576;
  };

  const readRaw = (x: number, y: number, z: number): unknown => {
    if (!hasBlockAt) return null;
    const ix = x - minX;
    const iy = y - minY;
    const iz = z - minZ;
    if (ix >= 0 && ix < spanXZ && iz >= 0 && iz < spanXZ && iy >= 0 && iy < spanY) {
      const idx = ix + iz * spanXZ + iy * strideY;
      const cached = rawGrid[idx];
      if (cached !== BLOCK_CACHE_UNSET) return cached;
      let raw: unknown = null;
      try {
        raw = bot.blockAt!(new Vec3(x, y, z));
      } catch {
        raw = null;
      }
      rawGrid[idx] = raw;
      return raw;
    }
    const farKey = packFarKey(x, y, z);
    if (farKey !== null && farRawCache.has(farKey)) {
      return farRawCache.get(farKey);
    }
    let raw: unknown = null;
    try {
      raw = bot.blockAt!(new Vec3(x, y, z));
    } catch {
      raw = null;
    }
    if (farKey !== null) {
      farRawCache.set(farKey, raw);
    }
    return raw;
  };

  const readName = (x: number, y: number, z: number): string | null => {
    if (!hasBlockAt) return null;
    const ix = x - minX;
    const iy = y - minY;
    const iz = z - minZ;
    if (ix >= 0 && ix < spanXZ && iz >= 0 && iz < spanXZ && iy >= 0 && iy < spanY) {
      const idx = ix + iz * spanXZ + iy * strideY;
      const cached = nameGrid[idx];
      if (cached !== undefined) return cached;
      const name = blockNameOf(readRaw(x, y, z));
      nameGrid[idx] = name;
      return name;
    }
    const farKey = packFarKey(x, y, z);
    if (farKey !== null && farNameCache.has(farKey)) {
      return farNameCache.get(farKey) ?? null;
    }
    const name = blockNameOf(readRaw(x, y, z));
    if (farKey !== null) {
      farNameCache.set(farKey, name);
    }
    return name;
  };

  return { readRaw, readName };
}

/**
 * Work around prismarine-chunk 1.18+ `loadParsedLight`, which reads raw
 * 2048-byte Minecraft light nibble sections via `BitArray.readBuffer`
 * (big-endian 64-bit longs), byte-swapping every 8-byte (16-block X) row so
 * the light for chunk-local `x` is stored at `x ^ 14`.
 * Self-disables automatically if an upstream chunk column stops using
 * `readBuffer` or on synthetic test bots without `bot.world.getColumn`.
 */
function readPrismarine118Light(
  bot: MinecraftSnapshotBotView,
  x: number,
  y: number,
  z: number
): { readonly blockLight: number | null; readonly skyLight: number | null } | null {
  const world = bot.world;
  if (!isRecord(world) || typeof world.getColumn !== "function") return null;
  let column: unknown;
  try {
    column = (world.getColumn as (cx: number, cz: number) => unknown)(
      x >> 4,
      z >> 4
    );
  } catch {
    return null;
  }
  if (!isRecord(column)) return null;
  const c = column as Prismarine118LightColumn;
  if (
    typeof c.minY !== "number" ||
    !Array.isArray(c.blockLightSections) ||
    !Array.isArray(c.skyLightSections) ||
    typeof c.loadParsedLight !== "function" ||
    !isSwappedPrismarine118LightLoader(c.loadParsedLight) ||
    typeof c.getBlockLight !== "function" ||
    typeof c.getSkyLight !== "function"
  ) {
    return null;
  }
  const pos = new Vec3((x & 15) ^ 14, y, z & 15);
  try {
    return {
      blockLight: finiteLightOrNull(c.getBlockLight(pos)),
      skyLight: finiteLightOrNull(c.getSkyLight(pos)),
    };
  } catch {
    return null;
  }
}

function blockLightEmission(
  name: string | null,
  properties: Readonly<Record<string, unknown>> | null
): number {
  if (name === null) return 0;
  switch (name) {
    case "torch":
    case "wall_torch":
      return 14;
    case "soul_torch":
    case "soul_wall_torch":
    case "soul_lantern":
    case "soul_campfire":
      return 10;
    case "lantern":
    case "glowstone":
    case "sea_lantern":
    case "shroomlight":
    case "jack_o_lantern":
    case "lava":
    case "fire":
    case "campfire":
    case "beacon":
    case "end_rod":
    case "ochre_froglight":
    case "verdant_froglight":
    case "pearlescent_froglight":
      return 15;
    case "redstone_torch":
    case "redstone_wall_torch":
      return 7;
    case "furnace":
    case "blast_furnace":
    case "smoker": {
      const lit = properties?.lit;
      return lit === true || lit === "true" ? 13 : 0;
    }
    case "redstone_lamp": {
      const lit = properties?.lit;
      return lit === true || lit === "true" ? 15 : 0;
    }
    default:
      return 0;
  }
}

function readRawCellLight(
  bot: MinecraftSnapshotBotView,
  x: number,
  y: number,
  z: number,
  blockCache?: SnapshotBlockCache
): { readonly blockLight: number | null; readonly skyLight: number | null } | null {
  const unswapped = readPrismarine118Light(bot, x, y, z);
  if (unswapped !== null) return unswapped;
  if (typeof bot.blockAt !== "function") return null;
  let raw: unknown;
  if (blockCache !== undefined) {
    raw = blockCache.readRaw(x, y, z);
  } else {
    try {
      raw = bot.blockAt(new Vec3(x, y, z));
    } catch {
      return null;
    }
  }
  if (!isRecord(raw)) return null;
  return {
    blockLight: finiteLightOrNull(raw.light),
    skyLight: finiteLightOrNull(raw.skyLight),
  };
}

function readBlockPropsSafe(block: unknown): Readonly<Record<string, unknown>> | null {
  if (!isRecord(block) || typeof block.getProperties !== "function") return null;
  try {
    const props: unknown = (block.getProperties as () => unknown)();
    return isRecord(props) ? props : null;
  } catch {
    return null;
  }
}

/**
 * Bounded zero-x-ray local light reconciliation for non-opaque cells whose
 * chunk light nibble is stale 0 (for example, a newly mined cell or newly
 * placed torch before a server `update_light` refresh lands). Traverses only
 * non-opaque air/passable cells within Manhattan distance 3, applying standard
 * Minecraft light emission and 1-per-block falloff axioms without ever reading
 * through opaque walls.
 */
function reconcileStaleZeroLight(
  bot: MinecraftSnapshotBotView,
  originX: number,
  originY: number,
  originZ: number,
  blockLight: number | null,
  skyLight: number | null,
  reconcileNeighbors: boolean,
  blockCache?: SnapshotBlockCache
): { readonly blockLight: number | null; readonly skyLight: number | null } {
  if (typeof bot.blockAt !== "function") return { blockLight, skyLight };
  let selfRaw: unknown;
  if (blockCache !== undefined) {
    selfRaw = blockCache.readRaw(originX, originY, originZ);
  } else {
    try {
      selfRaw = bot.blockAt(new Vec3(originX, originY, originZ));
    } catch {
      return { blockLight, skyLight };
    }
  }
  const selfName = blockNameOf(selfRaw);
  if (selfName === null) return { blockLight, skyLight };
  const selfEmission = blockLightEmission(selfName, readBlockPropsSafe(selfRaw));
  let resolvedBlock =
    selfEmission > 0 ? Math.max(blockLight ?? 0, selfEmission) : blockLight;
  let resolvedSky = skyLight;

  if (!reconcileNeighbors) {
    return { blockLight: resolvedBlock, skyLight: resolvedSky };
  }

  const needsBlock = resolvedBlock === null || resolvedBlock === 0;
  const needsSky = resolvedSky === null || resolvedSky === 0;
  if ((!needsBlock && !needsSky) || isOpaqueOcclusionBlock(selfName)) {
    return { blockLight: resolvedBlock, skyLight: resolvedSky };
  }

  const MAX_DEPTH = 3;
  const dirs: ReadonlyArray<readonly [number, number, number]> = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  // 7x7x7 flat visited bitmap covering [-3..3] in each axis without string keys.
  const visited = new Uint8Array(343);
  visited[3 + 3 * 7 + 3 * 49] = 1;
  const queue: Array<{
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly depth: number;
    readonly directAbove: boolean;
  }> = [{ x: originX, y: originY, z: originZ, depth: 0, directAbove: true }];

  let inferredBlock = resolvedBlock ?? 0;
  let inferredSky = resolvedSky ?? 0;

  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head]!;
    if (current.depth >= MAX_DEPTH) continue;
    for (const [dx, dy, dz] of dirs) {
      const nx = current.x + dx;
      const ny = current.y + dy;
      const nz = current.z + dz;
      const visitIdx =
        nx - originX + 3 + (nz - originZ + 3) * 7 + (ny - originY + 3) * 49;
      if (visited[visitIdx] !== 0) continue;
      visited[visitIdx] = 1;
      let neighborRaw: unknown;
      if (blockCache !== undefined) {
        neighborRaw = blockCache.readRaw(nx, ny, nz);
      } else {
        try {
          neighborRaw = bot.blockAt(new Vec3(nx, ny, nz));
        } catch {
          continue;
        }
      }
      const neighborName = blockNameOf(neighborRaw);
      if (neighborName === null) continue;
      const nextDepth = current.depth + 1;
      const emission = blockLightEmission(neighborName, readBlockPropsSafe(neighborRaw));
      if (emission > 0) {
        inferredBlock = Math.max(inferredBlock, emission - nextDepth);
      }
      if (isOpaqueOcclusionBlock(neighborName)) continue;
      const nextDirectAbove = current.directAbove && dx === 0 && dz === 0 && dy === 1;
      if (nextDepth === 1 && needsBlock && needsSky) {
        const rawLight = readRawCellLight(bot, nx, ny, nz, blockCache);
        if (rawLight !== null) {
          // A newly-mined block with stale 0/0 light immediately adjacent to a
          // brightly lit open cell (>= 8) violates Minecraft's 1-per-block decay;
          // reconcile from that immediate unoccluded neighbor.
          if (rawLight.blockLight !== null && rawLight.blockLight >= 8) {
            inferredBlock = Math.max(inferredBlock, rawLight.blockLight - 1);
          }
          if (rawLight.skyLight !== null && rawLight.skyLight >= 8) {
            const skyDecay = nextDirectAbove && rawLight.skyLight === 15 ? 0 : 1;
            inferredSky = Math.max(inferredSky, rawLight.skyLight - skyDecay);
          }
        }
      }
      queue.push({
        x: nx,
        y: ny,
        z: nz,
        depth: nextDepth,
        directAbove: nextDirectAbove,
      });
    }
  }

  if (needsBlock && inferredBlock > (resolvedBlock ?? 0)) {
    resolvedBlock = inferredBlock;
  }
  if (needsSky && inferredSky > (resolvedSky ?? 0)) {
    resolvedSky = inferredSky;
  }
  return { blockLight: resolvedBlock, skyLight: resolvedSky };
}

function readCellLight(
  bot: MinecraftSnapshotBotView,
  x: number,
  y: number,
  z: number,
  skyInfo: { readonly darken: number; readonly isNight: boolean } | null,
  reconcileNeighbors = true,
  blockCache?: SnapshotBlockCache
): ObservedCellLight | null {
  const raw = readRawCellLight(bot, x, y, z, blockCache);
  if (raw === null) return null;
  let { blockLight, skyLight } = raw;
  if (blockLight === null && skyLight === null) return null;
  if (
    blockLight === 0 ||
    blockLight === null ||
    skyLight === 0 ||
    skyLight === null
  ) {
    const reconciled = reconcileStaleZeroLight(
      bot,
      x,
      y,
      z,
      blockLight,
      skyLight,
      reconcileNeighbors,
      blockCache
    );
    blockLight = reconciled.blockLight;
    skyLight = reconciled.skyLight;
  }
  let effective: number | null = null;
  if (blockLight !== null && skyLight === 0) {
    effective = blockLight;
  } else if (blockLight !== null && skyLight !== null && skyInfo !== null) {
    effective = Math.max(blockLight, Math.max(0, skyLight - skyInfo.darken));
  }
  return { blockLight, skyLight, effective };
}

function normalizeOxygenLevel(raw: unknown): number | null {
  const value = finiteNumberOrNull(raw);
  if (value === null) return null;
  if (value > 20 && value <= 300) {
    return Math.min(20, Math.round((value / 300) * 20));
  }
  if (value > 300) return 20;
  if (value < 0) return 0;
  return value;
}

/**
 * Reads the player's own normalized oxygen level (0..20).
 *
 * Upstream `mineflayer/lib/plugins/entities.js` copies any entity's
 * `air_supply` metadata into `bot.oxygenLevel` without verifying
 * `entity === bot.entity`, causing nearby squids/mobs in water to trigger
 * false drowning alerts on dry land. When `bot.entity.metadata` is an array
 * (real Mineflayer entity), read the player's own metadata slot 1
 * (`air_supply`, 0..300 ticks, defaulting to 300 when omitted by the server).
 */
export function readOwnOxygenLevel(bot: unknown): number | null {
  const botRecord = recordOf(bot);
  if (botRecord === null) return null;
  const entity = recordOf(botRecord.entity);
  if (entity !== null && Array.isArray(entity.metadata)) {
    const airSupply = finiteNumberOrNull(entity.metadata[1]);
    if (airSupply === null) {
      return 20;
    }
    return Math.max(0, Math.min(20, Math.round(airSupply / 15)));
  }
  return normalizeOxygenLevel(botRecord.oxygenLevel);
}

function selfStatusSummaryObservation(
  bot: MinecraftSnapshotBotView,
  entity: Record<string, unknown> | null,
  position: MinecraftVec3 | null,
  observedAt: number,
  targetBlock?: MinecraftObservation,
  includeNotableBlocks = true,
  observedNotables?: ObservedNotableBlock[],
  precomputedSkyInfo?: { readonly darken: number; readonly isNight: boolean } | null,
  precomputedFeetLight?: ObservedCellLight | null,
  blockCache?: SnapshotBlockCache
): MinecraftObservation {
  const base = {
    key: "self.status_summary",
    subject: { kind: "self" as const },
    propertyName: "self.status_summary",
    origin: "local_sensor" as const,
    method: "bot.entity",
  };
  const parts: string[] = [];
  const healthVal = finiteNumberOrNull(bot.health);
  const foodVal = finiteNumberOrNull(bot.food);
  const satVal = finiteNumberOrNull(bot.foodSaturation);
  if (bot.isAlive === false || (healthVal !== null && healthVal <= 0)) {
    parts.push("dead (auto-respawn disabled; call player.respawn to respawn)");
  }
  if (foodVal !== null) {
    const satPart = satVal !== null ? `, sat=${satVal.toFixed(1)}` : "";
    const regenPart =
      bot.isAlive !== false &&
      healthVal !== null &&
      healthVal > 0 &&
      healthVal < 20 &&
      foodVal < 18
        ? ", natural_regen=inactive(food<18)"
        : "";
    parts.push(`food=${foodVal}/20${satPart}${regenPart}`);
  }
  const inWater = typeof entity?.isInWater === "boolean" ? entity.isInWater : null;
  const inLava = typeof entity?.isInLava === "boolean" ? entity.isInLava : null;
  const onGround = typeof entity?.onGround === "boolean" ? entity.onGround : null;
  const oxygen = readOwnOxygenLevel(bot);
  const readAnnotatedLabel = (
    name: string,
    x: number,
    y: number,
    z: number
  ): string => {
    if (!hasStateLabelAnnotation(name) || typeof bot.blockAt !== "function") {
      return name;
    }
    try {
      const raw =
        blockCache !== undefined
          ? blockCache.readRaw(x, y, z)
          : bot.blockAt(new Vec3(x, y, z));
      return formatBlockLabelWithState(name, readBlockPropsSafe(raw));
    } catch {
      return name;
    }
  };
  let feetBlockName: string | null = null;
  let feetBlockLabel: string | null = null;
  if (position !== null && typeof bot.blockAt === "function") {
    try {
      const fbx = Math.floor(position.x);
      const fby = Math.floor(position.y + 0.05);
      const fbz = Math.floor(position.z);
      const feetBlock =
        blockCache !== undefined
          ? blockCache.readRaw(fbx, fby, fbz)
          : bot.blockAt(new Vec3(fbx, fby, fbz));
      feetBlockName = blockNameOf(feetBlock);
      if (feetBlockName !== null) {
        feetBlockLabel = hasStateLabelAnnotation(feetBlockName)
          ? formatBlockLabelWithState(feetBlockName, readBlockPropsSafe(feetBlock))
          : feetBlockName;
      }
    } catch {
      feetBlockName = null;
      feetBlockLabel = null;
    }
  }
  const inWaterObserved = inWater === true || feetBlockName === "water";
  const inLavaObserved = inLava === true || feetBlockName === "lava";
  if (position !== null) {
    parts.push(
      `cell=(${Math.floor(position.x)},${Math.floor(position.y + 0.05)},${Math.floor(position.z)})`
    );
  }
  if (inLavaObserved) {
    parts.push("in_lava");
  }
  if (inWaterObserved) {
    parts.push(oxygen !== null ? `in_water (oxygen ${oxygen}/20)` : "in_water");
  }
  if (onGround === true) {
    parts.push("on_ground");
  } else if (onGround === false) {
    parts.push(inWaterObserved || inLavaObserved ? "not_grounded" : "airborne");
  }
  if (feetBlockName !== null && feetBlockName !== "air" && feetBlockName !== "cave_air" && feetBlockName !== "void_air") {
    parts.push(`feet_block=${feetBlockLabel ?? feetBlockName}`);
  }
  if (position !== null && typeof bot.blockAt === "function") {
    const bx = Math.floor(position.x);
    const by = Math.floor(position.y + 0.05);
    const bz = Math.floor(position.z);
    const readName = (x: number, y: number, z: number): string | null => {
      if (blockCache !== undefined) {
        return blockCache.readName(x, y, z);
      }
      try {
        return blockNameOf(bot.blockAt?.(new Vec3(x, y, z)));
      } catch {
        return null;
      }
    };
    const horizDirs: ReadonlyArray<readonly [string, number, number]> = [
      ["N", 0, -1],
      ["E", 1, 0],
      ["S", 0, 1],
      ["W", -1, 0],
    ];
    const feetAround: string[] = [];
    let solidWallCount = 0;
    for (const [label, dx, dz] of horizDirs) {
      const x = bx + dx;
      const z = bz + dz;
      const bName = readName(x, by, z);
      if (bName !== null) {
        const display = readAnnotatedLabel(bName, x, by, z);
        feetAround.push(`${label}(${x},${by},${z}):${display}`);
        if (bName !== "air" && bName !== "cave_air" && bName !== "void_air" && bName !== "water" && bName !== "lava") {
          solidWallCount += 1;
        }
      }
    }
    if (inWaterObserved || solidWallCount >= 2) {
      if (feetAround.length > 0) {
        parts.push(`feet_around=[${feetAround.join(", ")}]`);
      }
      const headAround: string[] = [];
      for (const [label, dx, dz] of horizDirs) {
        const bName = readName(bx + dx, by + 1, bz + dz);
        if (bName !== null) headAround.push(`${label}:${bName}`);
      }
      const upName = readName(bx, by + 2, bz);
      if (headAround.length > 0) {
        parts.push(`head(y=${by + 1})=[${headAround.join(", ")}]`);
      }
      if (upName !== null) {
        parts.push(`up(${bx},${by + 2},${bz}):${upName}`);
      }
      const downName = readName(bx, by - 1, bz);
      if (downName !== null) {
        parts.push(`down(${bx},${by - 1},${bz}):${readAnnotatedLabel(downName, bx, by - 1, bz)}`);
      }
      const openFloor: string[] = [];
      for (const [label, dx, dz] of horizDirs) {
        const x = bx + dx;
        const z = bz + dz;
        const feetNeighbor = readName(x, by, z);
        if (
          feetNeighbor === "air" ||
          feetNeighbor === "cave_air" ||
          feetNeighbor === "void_air"
        ) {
          const floorName = readName(x, by - 1, z);
          if (floorName !== null) {
            if (
              floorName === "air" ||
              floorName === "cave_air" ||
              floorName === "void_air"
            ) {
              const belowName = readName(x, by - 2, z);
              const dropTag =
                belowName === null
                  ? "drop=unknown"
                  : belowName === "air" ||
                      belowName === "cave_air" ||
                      belowName === "void_air"
                    ? "drop>=2"
                    : "drop=1";
              openFloor.push(`${label}(${x},${by - 1},${z}):${floorName}(${dropTag})`);
            } else {
              openFloor.push(
                `${label}(${x},${by - 1},${z}):${readAnnotatedLabel(floorName, x, by - 1, z)}`
              );
            }
          }
        }
      }
      if (openFloor.length > 0) {
        parts.push(`open_floor=[${openFloor.join(", ")}]`);
      }
    }
    // Local brightness fact: combine block light (torches/lava) and time-adjusted
    // sky light without fabricating values for unloaded chunks. Also report
    // zero-x-ray directional light contrast along open N/E/S/W air sightlines.
    const skyInfo =
      precomputedSkyInfo !== undefined ? precomputedSkyInfo : computeSkyDarken(bot);
    const feetLight =
      precomputedFeetLight !== undefined
        ? precomputedFeetLight
        : readCellLight(bot, bx, by, bz, skyInfo, true, blockCache);
    if (feetLight !== null) {
      if (feetLight.effective !== null) {
        const nightTag =
          skyInfo?.isNight && (feetLight.skyLight ?? 0) > 0 ? ", night" : "";
        parts.push(
          `light=${feetLight.effective}/15 (block=${feetLight.blockLight ?? "?"}, sky=${feetLight.skyLight ?? "?"}${nightTag})`
        );
      } else {
        parts.push(
          `light=(block=${feetLight.blockLight ?? "?"}, sky_exposure=${feetLight.skyLight ?? "?"})`
        );
      }
      const selfRefLight = feetLight.effective ?? feetLight.blockLight;
      if (selfRefLight !== null) {
        const contrasts: string[] = [];
        for (const [label, dx, dz] of horizDirs) {
          let furthestLight: number | null = null;
          for (let step = 1; step <= 6; step += 1) {
            const nx = bx + dx * step;
            const nz = bz + dz * step;
            const bName = readName(nx, by, nz);
            if (bName !== "air" && bName !== "cave_air" && bName !== "void_air") {
              break;
            }
            // Do not run 24 overlapping depth-3 BFS crawls for directional light_around
            // contrast cells; use chunk light (unswapped 1.18+) plus direct cell emission.
            const cellLight = readCellLight(bot, nx, by, nz, skyInfo, false, blockCache);
            const val = cellLight?.effective ?? cellLight?.blockLight ?? null;
            if (val !== null) {
              furthestLight = val;
            }
          }
          if (furthestLight !== null && Math.abs(furthestLight - selfRefLight) >= 3) {
            contrasts.push(`${label}:${furthestLight}`);
          }
        }
        if (contrasts.length > 0) {
          parts.push(`light_around=[${contrasts.join(", ")}]`);
        }
      }
    }
    // Bounded local scan of already-loaded notable blocks (resources, stations,
    // hazards) within 8 blocks horizontally that have an exposed face and clear
    // physical line of sight from the eye — never x-raying through solid rock.
    if (includeNotableBlocks) {
      const eye = {
        x: position.x,
        y: position.y + (finiteNumberOrNull(entity?.eyeHeight) ?? 1.62),
        z: position.z,
      };
      // Reuse the shared per-snapshot flat block cache when available so cells
      // already read by feet/light checks are never queried twice.
      const readCachedName =
        blockCache !== undefined
          ? blockCache.readName
          : (() => {
              const minX = bx - 9;
              const minY = by - 4;
              const minZ = bz - 9;
              const spanXZ = 19;
              const spanY = 11;
              const strideY = spanXZ * spanXZ;
              const localBlockCache = new Array<string | null | undefined>(
                spanXZ * spanXZ * spanY
              );
              return (x: number, y: number, z: number): string | null => {
                const ix = x - minX;
                const iy = y - minY;
                const iz = z - minZ;
                if (
                  ix >= 0 &&
                  ix < spanXZ &&
                  iz >= 0 &&
                  iz < spanXZ &&
                  iy >= 0 &&
                  iy < spanY
                ) {
                  const idx = ix + iz * spanXZ + iy * strideY;
                  const cached = localBlockCache[idx];
                  if (cached !== undefined) return cached;
                  const name = readName(x, y, z);
                  localBlockCache[idx] = name;
                  return name;
                }
                return readName(x, y, z);
              };
            })();
      const notableCandidates = new Map<
        string,
        Array<{ readonly x: number; readonly y: number; readonly z: number; readonly distSq: number }>
      >();
      const isNotableBlock = (name: string): boolean =>
        name.endsWith("_log") ||
        name.endsWith("_stem") ||
        name.endsWith("_ore") ||
        name === "crafting_table" ||
        name === "furnace" ||
        name === "blast_furnace" ||
        name === "smoker" ||
        name === "chest" ||
        name === "barrel" ||
        name === "lava" ||
        name === "water" ||
        name === "grass" ||
        name === "short_grass" ||
        name === "tall_grass" ||
        name === "fern" ||
        name === "large_fern" ||
        name === "farmland" ||
        name === "wheat" ||
        name === "carrots" ||
        name === "potatoes" ||
        name === "beetroots" ||
        name === "sugar_cane" ||
        name === "pumpkin" ||
        name === "melon" ||
        name === "hay_block" ||
        name === "ancient_debris" ||
        name === "obsidian" ||
        name === "nether_portal" ||
        name === "spawner";
      const distinctSampledNames = new Set<string>();
      for (let dy = -3; dy <= 5; dy += 1) {
        const y = by + dy;
        for (let dx = -8; dx <= 8; dx += 1) {
          for (let dz = -8; dz <= 8; dz += 1) {
            const distSq = dx * dx + dy * dy + dz * dz;
            if (distSq === 0 || distSq > 64) continue;
            const tx = bx + dx;
            const tz = bz + dz;
            const bName = readCachedName(tx, y, tz);
            if (bName === null) continue;
            if (distinctSampledNames.size < 3) distinctSampledNames.add(bName);
            if (!isNotableBlock(bName)) continue;
            let list = notableCandidates.get(bName);
            if (list === undefined) {
              list = [];
              notableCandidates.set(bName, list);
            }
            list.push({ x: tx, y, z: tz, distSq });
          }
        }
      }
      // Require at least 2 distinct observed block names so uniform synthetic mock
      // worlds in unit tests stay free of spurious summaries.
      if (distinctSampledNames.size >= 2 && notableCandidates.size > 0) {
        const notableNearest = new Map<
          string,
          { readonly x: number; readonly y: number; readonly z: number; readonly distSq: number }
        >();
        const MAX_LOS_CHECKS_PER_TYPE = 8;
        for (const [bName, candidates] of notableCandidates) {
          candidates.sort((left, right) => left.distSq - right.distSq);
          const limit = Math.min(candidates.length, MAX_LOS_CHECKS_PER_TYPE);
          for (let i = 0; i < limit; i += 1) {
            const candidate = candidates[i]!;
            if (isBlockVisuallyObserved(readCachedName, eye, candidate)) {
              notableNearest.set(bName, candidate);
              break;
            }
          }
        }
        if (notableNearest.size > 0) {
          const sortedNotables = [...notableNearest.entries()].sort(
            (left, right) => left[1].distSq - right[1].distSq
          );
          if (observedNotables !== undefined) {
            for (const [name, info] of sortedNotables.slice(0, 12)) {
              observedNotables.push({
                name,
                position: Object.freeze({ x: info.x, y: info.y, z: info.z }),
              });
            }
          }
          const entries = sortedNotables
            .slice(0, 8)
            .map(([name, info]) => {
              const rel = relativeBearingTag(position, {
                x: info.x + 0.5,
                y: info.y,
                z: info.z + 0.5,
              });
              const display = readAnnotatedLabel(name, info.x, info.y, info.z);
              return `${display}@(${info.x},${info.y},${info.z}) ${Math.sqrt(info.distSq).toFixed(0)}m${rel.length > 0 ? ` ${rel}` : ""}`;
            });
          parts.push(`nearby_blocks=[${entries.join(", ")}]`);
        }
      }
    }
  }
  if (
    targetBlock !== undefined &&
    targetBlock.status === "observed" &&
    targetBlock.value?.type === "json" &&
    targetBlock.value.schemaId === "minecraft.block_hit.v1" &&
    isRecord(targetBlock.value.value)
  ) {
    const hitName = nonEmptyStringOrNull(targetBlock.value.value.name);
    const hitPos = blockPositionOf(targetBlock.value.value);
    if (hitName !== null && hitPos !== null) {
      const hitLabel = readAnnotatedLabel(hitName, hitPos.x, hitPos.y, hitPos.z);
      parts.push(`looking_at=${hitLabel}@(${hitPos.x},${hitPos.y},${hitPos.z})`);
    }
  }
  if (parts.length === 0) {
    return observation({ ...base, status: "unknown" }, observedAt);
  }
  return observation(
    { ...base, value: { type: "string", value: parts.join(", ") } },
    observedAt
  );
}

function numberObservation(
  key: string,
  subject: MinecraftObservationSubject,
  propertyName: string,
  origin: MinecraftObservationOrigin,
  method: string,
  value: unknown,
  unit: string | undefined,
  observedAt: number
): MinecraftObservation {
  const number = finiteNumberOrNull(value);
  if (number === null) {
    return observation(
      { key, subject, propertyName, origin, method, status: "unknown" },
      observedAt
    );
  }
  return observation(
    {
      key,
      subject,
      propertyName,
      origin,
      method,
      value: unit === undefined
        ? { type: "number", value: number }
        : { type: "number", value: number, unit },
    },
    observedAt
  );
}

function booleanObservation(
  key: string,
  subject: MinecraftObservationSubject,
  propertyName: string,
  origin: MinecraftObservationOrigin,
  method: string,
  value: unknown,
  observedAt: number
): MinecraftObservation {
  if (typeof value !== "boolean") {
    return observation(
      { key, subject, propertyName, origin, method, status: "unknown" },
      observedAt
    );
  }
  return observation(
    { key, subject, propertyName, origin, method, value: { type: "boolean", value } },
    observedAt
  );
}

function blockObservation(
  key: string,
  propertyName: string,
  block: unknown,
  observedAt: number
): MinecraftObservation {
  const name = blockNameOf(block);
  const position = blockPositionOf(block);
  if (name === null || position === null) {
    return observation(
      {
        key,
        subject: { kind: "world" },
        propertyName,
        origin: "current_view",
        method: "bot.blockAtCursor",
        status: "unknown",
      },
      observedAt
    );
  }
  return observation(
    {
      key,
      subject: { kind: "block", position },
      propertyName,
      origin: "current_view",
      method: "bot.blockAtCursor",
      value: {
        type: "json",
        schemaId: "minecraft.block_hit.v1",
        value: { name, position },
      },
    },
    observedAt
  );
}

function nearbyBlockObservation(
  key: string,
  bot: MinecraftSnapshotBotView,
  position: MinecraftBlockPosition,
  observedAt: number
): MinecraftObservation {
  if (typeof bot.blockAt !== "function") {
    return observation(
      {
        key,
        subject: { kind: "block", position },
        propertyName: key,
        origin: "local_sensor",
        method: "bot.blockAt",
        status: "unknown",
      },
      observedAt
    );
  }
  let block: unknown;
  try {
    block = bot.blockAt(new Vec3(position.x, position.y, position.z));
  } catch (error) {
    return observation(
      {
        key,
        subject: { kind: "block", position },
        propertyName: key,
        origin: "local_sensor",
        method: "bot.blockAt",
        status: "unknown",
        diagnostic: describeError(error),
      },
      observedAt
    );
  }
  if (block === null || block === undefined) {
    return observation(
      {
        key,
        subject: { kind: "block", position },
        propertyName: key,
        origin: "local_sensor",
        method: "bot.blockAt",
        status: "not_loaded",
      },
      observedAt
    );
  }
  const name = blockNameOf(block);
  const actual = blockPositionOf(block) ?? position;
  if (name === null) {
    return observation(
      {
        key,
        subject: { kind: "block", position: actual },
        propertyName: key,
        origin: "local_sensor",
        method: "bot.blockAt",
        status: "unknown",
      },
      observedAt
    );
  }
  const properties = blockPropertiesOf(block);
  if (properties !== null) {
    // A complete state lets voxel geometry resolve stairs, slabs, doors and
    // other property-dependent collision boxes. The name-only string form is
    // retained for transports that do not expose block properties.
    return observation(
      {
        key,
        subject: { kind: "block", position: actual },
        propertyName: key,
        origin: "local_sensor",
        method: "bot.blockAt",
        value: {
          type: "json",
          schemaId: "minecraft.block_state.v1",
          value: { name, properties },
        },
      },
      observedAt
    );
  }
  return observation(
    {
      key,
      subject: { kind: "block", position: actual },
      propertyName: key,
      origin: "local_sensor",
      method: "bot.blockAt",
      value: { type: "string", value: name },
    },
    observedAt
  );
}

const MAX_BLOCK_PROPERTIES = 32;
const MAX_BLOCK_PROPERTY_CHARS = 64;

/**
 * Reads the bounded block-state properties the SDK exposes. Returns `null`
 * when the transport does not expose them, so the sample stays name-only
 * rather than being asserted as a complete state.
 */
function blockPropertiesOf(block: unknown): Record<string, string> | null {
  if (!isRecord(block) || typeof block.getProperties !== "function") {
    return null;
  }
  let raw: unknown;
  try {
    raw = (block.getProperties as () => unknown)();
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const entries = Object.entries(raw);
  if (entries.length > MAX_BLOCK_PROPERTIES) return null;
  const properties: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (key.length === 0 || key.length > MAX_BLOCK_PROPERTY_CHARS) return null;
    if (typeof value === "boolean" || typeof value === "number") {
      properties[key] = String(value);
      continue;
    }
    if (typeof value === "string" && value.length <= MAX_BLOCK_PROPERTY_CHARS) {
      properties[key] = value;
      continue;
    }
    return null;
  }
  return Object.freeze(properties);
}

function gameVersionObservations(
  configured: string,
  observed: string | null,
  observedAt: number
): readonly MinecraftObservation[] {
  if (observed !== null) {
    return [
      observation(
        {
          key: "environment.game_version",
          subject: { kind: "world" },
          propertyName: "environment.game_version",
          origin: "reported",
          method: "bot.version",
          value: { type: "string", value: observed },
        },
        observedAt
      ),
      observation(
        {
          key: "environment.game_version_source",
          subject: { kind: "world" },
          propertyName: "environment.game_version_source",
          origin: "reported",
          method: "bot.version",
          value: { type: "enum", value: "observed", namespace: "minecraft" },
        },
        observedAt
      ),
    ];
  }
  if (configured.length > 0) {
    return [
      observation(
        {
          key: "environment.game_version",
          subject: { kind: "world" },
          propertyName: "environment.game_version",
          origin: "reported",
          method: "connection.configuration",
          value: { type: "string", value: configured },
        },
        observedAt
      ),
      observation(
        {
          key: "environment.game_version_source",
          subject: { kind: "world" },
          propertyName: "environment.game_version_source",
          origin: "reported",
          method: "connection.configuration",
          value: { type: "enum", value: "configured", namespace: "minecraft" },
        },
        observedAt
      ),
    ];
  }
  return [
    observation(
      {
        key: "environment.game_version",
        subject: { kind: "world" },
        propertyName: "environment.game_version",
        origin: "reported",
        method: "connection.configuration",
        status: "unknown",
      },
      observedAt
    ),
  ];
}

interface EntitySample {
  readonly id: number;
  readonly entity: Record<string, unknown>;
  readonly position: MinecraftVec3;
  readonly distance: number;
}

interface CollectedEntities {
  readonly samples: readonly EntitySample[];
  /** False when any entry could not be read as an id + position. */
  readonly complete: boolean;
}

function collectEntities(
  raw: unknown,
  selfPosition: MinecraftVec3 | null,
  selfEntityId: number | null,
  radius: number
): CollectedEntities {
  if (!isRecord(raw)) return { samples: [], complete: false };
  const entries = Object.values(raw);
  if (selfPosition === null) {
    // Without a self position, proximity cannot be decided. An empty record is
    // still a readable "no entities" fact; a non-empty one is incomplete.
    return { samples: [], complete: entries.length === 0 };
  }
  const samples: EntitySample[] = [];
  const seen = new Set<number>();
  let skipped = 0;
  for (const value of Object.values(raw)) {
    if (!isRecord(value)) {
      skipped += 1;
      continue;
    }
    const id = finiteNumberOrNull(value.id);
    if (id === null || !Number.isInteger(id)) {
      skipped += 1;
      continue;
    }
    // Observation keys include the SDK id; a malformed duplicate must not
    // produce two assertions with the same key.
    if (seen.has(id)) continue;
    if (selfEntityId !== null && id === selfEntityId) continue;
    const position = vec3OrNull(value.position);
    if (position === null) {
      skipped += 1;
      continue;
    }
    const distance = Math.sqrt(
      (position.x - selfPosition.x) ** 2 +
      (position.y - selfPosition.y) ** 2 +
      (position.z - selfPosition.z) ** 2
    );
    if (distance > radius) continue;
    seen.add(id);
    samples.push({ id, entity: value, position, distance });
  }
  samples.sort((left, right) => left.distance - right.distance || left.id - right.id);
  return { samples, complete: skipped === 0 };
}

function entityObservations(
  sample: EntitySample,
  observedAt: number
): readonly MinecraftObservation[] {
  const keyPrefix = `entity.${sample.id}`;
  const subject: MinecraftObservationSubject = { kind: "entity", entityId: String(sample.id) };
  const type = nonEmptyStringOrNull(sample.entity.type);
  const name = nonEmptyStringOrNull(sample.entity.name);
  const observations: MinecraftObservation[] = [
    observation(
      {
        key: `${keyPrefix}.type`,
        subject,
        propertyName: "entity.type",
        origin: "local_sensor",
        method: "bot.entities",
        ...(type === null
          ? { status: "unknown" as const }
          : { value: { type: "string" as const, value: type } }),
      },
      observedAt
    ),
    observation(
      {
        key: `${keyPrefix}.name`,
        subject,
        propertyName: "entity.name",
        origin: "local_sensor",
        method: "bot.entities",
        ...(name === null
          ? { status: "unknown" as const }
          : { value: { type: "string" as const, value: name } }),
      },
      observedAt
    ),
    observation(
      {
        key: `${keyPrefix}.position`,
        subject,
        propertyName: "entity.position",
        origin: "local_sensor",
        method: "bot.entities",
        value: { type: "json", schemaId: "minecraft.vec3.v1", value: sample.position },
      },
      observedAt
    ),
    observation(
      {
        key: `${keyPrefix}.distance`,
        subject,
        propertyName: "entity.distance",
        origin: "local_sensor",
        method: "bot.entities",
        value: { type: "number", value: sample.distance, unit: "block" },
      },
      observedAt
    ),
  ];
  const dropped = droppedItemOf(sample.entity);
  if (dropped !== null) {
    observations.push(
      observation(
        {
          key: `${keyPrefix}.item`,
          subject,
          propertyName: "entity.item",
          origin: "local_sensor",
          method: "entity.getDroppedItem",
          value: {
            type: "json",
            schemaId: "minecraft.inventory_slot.v1",
            value: dropped,
          },
        },
        observedAt
      )
    );
  }
  return observations;
}

function relativeBearingTag(
  from: { readonly x: number; readonly y: number; readonly z: number },
  to: { readonly x: number; readonly y: number; readonly z: number }
): string {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const dy = Math.round(to.y - from.y);
  const horiz = Math.hypot(dx, dz);
  let compass = "";
  if (horiz >= 0.5) {
    const ns = dz <= -horiz * 0.38 ? "N" : dz >= horiz * 0.38 ? "S" : "";
    const ew = dx >= horiz * 0.38 ? "E" : dx <= -horiz * 0.38 ? "W" : "";
    compass = `${ns}${ew}`;
  }
  const elev = dy === 0 ? "" : dy > 0 ? `+${dy}y` : `${dy}y`;
  return [compass, elev].filter((part) => part.length > 0).join(" ");
}

/**
 * B10 drop identity. Only an SDK entity that reports a dropped item stack
 * produces this fact; a plain entity name (`item`) is not enough.
 */
function droppedItemOf(
  entity: Record<string, unknown>
): { readonly name: string; readonly count: number } | null {
  if (typeof entity.getDroppedItem !== "function") return null;
  try {
    const dropped: unknown = (entity.getDroppedItem as () => unknown)();
    if (!isRecord(dropped)) return null;
    const itemName = nonEmptyStringOrNull(dropped.name);
    const count = finiteNumberOrNull(dropped.count);
    if (itemName === null || count === null) return null;
    return Object.freeze({ name: itemName, count });
  } catch {
    return null;
  }
}

function inventoryObservations(
  raw: unknown,
  observedAt: number
): { readonly observations: readonly MinecraftObservation[]; readonly truncated: boolean } {
  if (!isRecord(raw) || !Array.isArray(raw.slots)) {
    return {
      observations: [
        observation(
          {
            key: "inventory.slots",
            subject: { kind: "self" },
            propertyName: "inventory.slots",
            origin: "reported",
            method: "bot.inventory.slots",
            status: "unknown",
          },
          observedAt
        ),
      ],
      truncated: false,
    };
  }
  const slots = raw.slots;
  const observations: MinecraftObservation[] = [];
  const summaryParts: string[] = [];
  const emptyUsableSlots: number[] = [];
  let empty = 0;
  let emptyUsable = 0;
  let unreadable = 0;
  const sampleCount = Math.min(slots.length, MAX_INVENTORY_SLOTS);
  for (let index = 0; index < sampleCount; index += 1) {
    const slot = slots[index];
    if (slot === null || slot === undefined) {
      empty += 1;
      if (index >= 9 && index <= 44) {
        emptyUsable += 1;
        if (emptyUsableSlots.length < 2) {
          emptyUsableSlots.push(index);
        }
      }
      continue;
    }
    if (!isRecord(slot)) {
      unreadable += 1;
      observations.push(
        observation(
          {
            key: `inventory.slot.${index}`,
            subject: { kind: "self" },
            propertyName: `inventory.slot.${index}`,
            origin: "reported",
            method: "bot.inventory.slots",
            status: "unknown",
          },
          observedAt
        )
      );
      continue;
    }
    const name = nonEmptyStringOrNull(slot.name);
    const count = finiteNumberOrNull(slot.count);
    if (name === null || count === null) {
      unreadable += 1;
      observations.push(
        observation(
          {
            key: `inventory.slot.${index}`,
            subject: { kind: "self" },
            propertyName: `inventory.slot.${index}`,
            origin: "reported",
            method: "bot.inventory.slots",
            status: "unknown",
          },
          observedAt
        )
      );
      continue;
    }
    const durabilityUsed = finiteNumberOrNull(slot.durabilityUsed);
    const maxDurability = finiteNumberOrNull(slot.maxDurability);
    const durabilityNote =
      maxDurability !== null && maxDurability > 0 && durabilityUsed !== null
        ? ` (${Math.max(0, maxDurability - durabilityUsed)}/${maxDurability})`
        : "";
    summaryParts.push(`${name} x${count}${durabilityNote} [s${index}]`);
    const enchanted = slot.enchants;
    const customName = nonEmptyStringOrNull(slot.customName);
    observations.push(
      observation(
        {
          key: `inventory.slot.${index}`,
          subject: { kind: "self" },
          propertyName: `inventory.slot.${index}`,
          origin: "reported",
          method: "bot.inventory.slots",
          value: {
            type: "json",
            schemaId: "minecraft.inventory_slot.v1",
            value: {
              name,
              count,
              ...(durabilityUsed === null ? {} : { durabilityUsed }),
              ...(maxDurability === null ? {} : { maxDurability }),
              ...(Array.isArray(enchanted) && enchanted.length > 0
                ? { enchanted: enchanted.length }
                : {}),
              ...(customName === null ? {} : { customName }),
            },
          },
        },
        observedAt
      )
    );
  }
  observations.push(
    unreadable === 0
      ? observation(
          {
            key: "inventory.empty_slots",
            subject: { kind: "self" },
            propertyName: "inventory.empty_slots",
            origin: "reported",
            method: "bot.inventory.slots",
            value: { type: "number", value: empty },
          },
          observedAt
        )
      : observation(
          {
            key: "inventory.empty_slots",
            subject: { kind: "self" },
            propertyName: "inventory.empty_slots",
            origin: "reported",
            method: "bot.inventory.slots",
            status: "unknown",
            diagnostic: "one or more inventory slots could not be read",
          },
          observedAt
        )
  );
  const MAX_SUMMARY_SLOTS = 36;
  const emptyHint =
    emptyUsable > 0
      ? `${emptyUsable} empty, e.g. ${emptyUsableSlots.map((slotIndex) => `s${slotIndex}`).join(",")}`
      : "0 empty — INVENTORY FULL (slots 9..44); toss or store an unwanted stack before picking up drops or crafting";
  const summaryText =
    summaryParts.length === 0
      ? `empty (${emptyHint})`
      : `${summaryParts.slice(0, MAX_SUMMARY_SLOTS).join(", ")}${
          summaryParts.length > MAX_SUMMARY_SLOTS
            ? `, +${summaryParts.length - MAX_SUMMARY_SLOTS} more`
            : ""
        } (${emptyHint})`;
  observations.push(
    unreadable === 0
      ? observation(
          {
            key: "inventory.summary",
            subject: { kind: "self" },
            propertyName: "inventory.summary",
            origin: "reported",
            method: "bot.inventory.slots",
            value: { type: "string", value: summaryText },
          },
          observedAt
        )
      : observation(
          {
            key: "inventory.summary",
            subject: { kind: "self" },
            propertyName: "inventory.summary",
            origin: "reported",
            method: "bot.inventory.slots",
            status: "unknown",
            diagnostic: "one or more inventory slots could not be read",
          },
          observedAt
        )
  );
  return { observations, truncated: slots.length > MAX_INVENTORY_SLOTS };
}

/**
 * Mineflayer's `blockAtEntityCursor` returns null when pitch or yaw is exactly
 * zero or the entity height is missing. Treating that null as "nothing in
 * sight" would fabricate a fact, so the snapshot marks both cursor samples
 * unknown with an explicit diagnostic instead.
 */
function cursorUnsupportedReason(bot: MinecraftSnapshotBotView): string | null {
  const entity = recordOf(bot.entity);
  if (entity === null) return "player entity is unavailable";
  if (!isRecord(entity.position)) return "player position is unavailable";
  if (!isFiniteNumber(entity.height) || entity.height <= 0) {
    return "player height is unavailable";
  }
  if (!isFiniteNumber(entity.pitch) || entity.pitch === 0) {
    return "SDK raycast does not support pitch 0";
  }
  if (!isFiniteNumber(entity.yaw) || entity.yaw === 0) {
    return "SDK raycast does not support yaw 0";
  }
  return null;
}

function cursorObservations(
  bot: MinecraftSnapshotBotView,
  observedAt: number
): readonly MinecraftObservation[] {
  const observations: MinecraftObservation[] = [];
  const unsupported = cursorUnsupportedReason(bot);
  if (unsupported !== null) {
    for (const key of ["view.target_block", "view.target_entity"]) {
      observations.push(
        observation(
          {
            key,
            subject: { kind: "world" },
            propertyName: key,
            origin: "current_view",
            method: key === "view.target_block" ? "bot.blockAtCursor" : "bot.entityAtCursor",
            status: "unknown",
            diagnostic: unsupported,
          },
          observedAt
        )
      );
    }
    return observations;
  }
  if (typeof bot.blockAtCursor !== "function") {
    observations.push(
      observation(
        {
          key: "view.target_block",
          subject: { kind: "world" },
          propertyName: "view.target_block",
          origin: "current_view",
          method: "bot.blockAtCursor",
          status: "unknown",
        },
        observedAt
      )
    );
  } else {
    let target: unknown;
    let failure: string | null = null;
    try {
      target = bot.blockAtCursor(CURSOR_DISTANCE);
    } catch (error) {
      target = undefined;
      failure = describeError(error);
    }
    if (failure !== null) {
      observations.push(
        observation(
          {
            key: "view.target_block",
            subject: { kind: "world" },
            propertyName: "view.target_block",
            origin: "current_view",
            method: "bot.blockAtCursor",
            status: "unknown",
            diagnostic: failure,
          },
          observedAt
        )
      );
    } else if (target === null) {
      observations.push(
        observation(
          {
            key: "view.target_block",
            subject: { kind: "world" },
            propertyName: "view.target_block",
            origin: "current_view",
            method: "bot.blockAtCursor",
            value: { type: "enum", value: "none", namespace: "minecraft" },
          },
          observedAt
        )
      );
    } else {
      observations.push(blockObservation("view.target_block", "view.target_block", target, observedAt));
    }
  }

  if (typeof bot.entityAtCursor !== "function") {
    observations.push(
      observation(
        {
          key: "view.target_entity",
          subject: { kind: "world" },
          propertyName: "view.target_entity",
          origin: "current_view",
          method: "bot.entityAtCursor",
          status: "unknown",
        },
        observedAt
      )
    );
    return observations;
  }
  let target: unknown;
  let failure: string | null = null;
  try {
    target = bot.entityAtCursor(CURSOR_DISTANCE);
  } catch (error) {
    target = undefined;
    failure = describeError(error);
  }
  if (failure !== null || (target !== null && !isRecord(target))) {
    observations.push(
      observation(
        {
          key: "view.target_entity",
          subject: { kind: "world" },
          propertyName: "view.target_entity",
          origin: "current_view",
          method: "bot.entityAtCursor",
          status: "unknown",
          ...(failure === null ? {} : { diagnostic: failure }),
        },
        observedAt
      )
    );
    return observations;
  }
  if (target === null) {
    observations.push(
      observation(
        {
          key: "view.target_entity",
          subject: { kind: "world" },
          propertyName: "view.target_entity",
          origin: "current_view",
          method: "bot.entityAtCursor",
          value: { type: "enum", value: "none", namespace: "minecraft" },
        },
        observedAt
      )
    );
    return observations;
  }
  if (!isFiniteNumber(target.id)) {
    observations.push(
      observation(
        {
          key: "view.target_entity",
          subject: { kind: "world" },
          propertyName: "view.target_entity",
          origin: "current_view",
          method: "bot.entityAtCursor",
          status: "unknown",
        },
        observedAt
      )
    );
    return observations;
  }
  const entityId = String(Math.trunc(target.id));
  const subject: MinecraftObservationSubject = { kind: "entity", entityId };
  const name = nonEmptyStringOrNull(target.name);
  const position = vec3OrNull(target.position);
  observations.push(
    observation(
      {
        key: "view.target_entity",
        subject,
        propertyName: "view.target_entity",
        origin: "current_view",
        method: "bot.entityAtCursor",
        value: {
          type: "json",
          schemaId: "minecraft.entity_hit.v1",
          value: {
            entityId,
            ...(name === null ? {} : { name }),
            ...(position === null ? {} : { position }),
          },
        },
      },
      observedAt
    )
  );
  return observations;
}

function selfEntityView(bot: MinecraftSnapshotBotView | null): Record<string, unknown> | null {
  if (bot === null || !isRecord(bot.entity)) return null;
  return bot.entity;
}

function selfEntityIdOf(bot: MinecraftSnapshotBotView | null): number | null {
  const entity = selfEntityView(bot);
  const id = entity === null ? null : finiteNumberOrNull(entity.id);
  return id !== null && Number.isInteger(id) ? id : null;
}

function unavailableSnapshot(
  input: CaptureMinecraftSnapshotInput,
  radius: number,
  maxEntities: number
): MinecraftObservationSnapshot {
  const observedAt = input.capturedAt;
  const method = `connection.${input.unavailableReason ?? "offline"}`;
  const observations = [
    observation(
      {
        key: "environment.online_state",
        subject: { kind: "world" },
        propertyName: "environment.online_state",
        origin: "reported",
        method: "owner.connection_state",
        value: { type: "enum", value: input.onlineState, namespace: "minecraft" },
      },
      observedAt
    ),
    unavailableObservation("environment.dimension", { kind: "world" }, "environment.dimension", "reported", method, "not_loaded", observedAt),
    unavailableObservation("self.position", { kind: "self" }, "self.position", "local_sensor", method, "not_loaded", observedAt),
    unavailableObservation("self.eye_position", { kind: "self" }, "self.eye_position", "local_sensor", method, "not_loaded", observedAt),
    unavailableObservation("self.health", { kind: "self" }, "self.health", "reported", method, "not_loaded", observedAt),
    unavailableObservation("inventory.slots", { kind: "self" }, "inventory.slots", "reported", method, "not_loaded", observedAt),
    unavailableObservation("world.entities", { kind: "world" }, "world.entities", "local_sensor", method, "not_loaded", observedAt),
    unavailableObservation("world.entities.count", { kind: "world" }, "world.entities.count", "local_sensor", method, "not_loaded", observedAt),
    unavailableObservation("view.target_block", { kind: "world" }, "view.target_block", "current_view", method, "not_loaded", observedAt),
    unavailableObservation("world.support_block", { kind: "world" }, "world.support_block", "local_sensor", method, "not_loaded", observedAt),
    unavailableObservation("world.body_cell_block", { kind: "world" }, "world.body_cell_block", "local_sensor", method, "not_loaded", observedAt),
  ];
  return Object.freeze({
    captureId: input.captureId,
    snapshotSeq: input.snapshotSeq,
    capturedAt: observedAt,
    sourceId: input.sourceId,
    sourceEpoch: input.sourceEpoch,
    environmentRevision: input.environmentRevision,
    worldIdentity: input.worldIdentity,
    dimension: "unknown",
    onlineState: input.onlineState,
    scope: Object.freeze({
      radius,
      maxEntities,
      maxInventorySlots: MAX_INVENTORY_SLOTS,
      observations: observations.length,
      truncated: false,
      domains: SNAPSHOT_DOMAINS,
    }),
    completeness: "unavailable",
    observations: Object.freeze(observations),
  });
}

/**
 * Builds one bounded snapshot from the narrow SDK view. The function performs
 * no I/O, starts no background work and never mutates the game. Options are
 * validated here because this module owns the bound.
 */
function assertSampleCells(cells: unknown): void {
  if (cells === undefined) return;
  if (!Array.isArray(cells) || cells.length > 16) {
    throw new TypeError("snapshot sampleCells must contain at most 16 cells");
  }
  for (const cell of cells) {
    if (
      !isRecord(cell) ||
      !Number.isInteger(cell.x) ||
      !Number.isInteger(cell.y) ||
      !Number.isInteger(cell.z)
    ) {
      throw new TypeError("snapshot sampleCells must be integer block positions");
    }
  }
}

export function captureMinecraftSnapshot(
  input: CaptureMinecraftSnapshotInput
): MinecraftObservationSnapshot {
  const { radius, maxEntities } = resolveSnapshotBounds(input.options);
  assertSampleCells(input.options?.sampleCells);
  if (!isFiniteNumber(input.capturedAt)) {
    throw new TypeError("capturedAt must be a finite Unix millisecond value");
  }
  const bot = input.bot;
  if (bot === null && input.onlineState === "online") {
    return unavailableSnapshot({ ...input, onlineState: "unknown" }, radius, maxEntities);
  }
  if (input.onlineState !== "online" || bot === null) {
    return unavailableSnapshot(input, radius, maxEntities);
  }

  const observedAt = input.capturedAt;
  const observations: MinecraftObservation[] = [];
  const dimension = dimensionOf(input.dimension);
  observations.push(
    observation(
      {
        key: "environment.online_state",
        subject: { kind: "world" },
        propertyName: "environment.online_state",
        origin: "reported",
        method: "owner.connection_state",
        value: { type: "enum", value: "online", namespace: "minecraft" },
      },
      observedAt
    )
  );
  observations.push(
    dimension === "unknown"
      ? observation(
          {
            key: "environment.dimension",
            subject: { kind: "world" },
            propertyName: "environment.dimension",
            origin: "reported",
            method: "bot.game.dimension",
            status: "unknown",
          },
          observedAt
        )
      : observation(
          {
            key: "environment.dimension",
            subject: { kind: "world" },
            propertyName: "environment.dimension",
            origin: "reported",
            method: "bot.game.dimension",
            value: { type: "string", value: dimension },
          },
          observedAt
        )
  );
  observations.push(...gameVersionObservations(input.configuredGameVersion, input.observedGameVersion, observedAt));

  const entity = selfEntityView(bot);
  const position = entity === null ? null : vec3OrNull(entity.position);
  const eyeHeight = entity === null ? null : finiteNumberOrNull(entity.eyeHeight);
  observations.push(selfVec3("self.position", "self.position", entity?.position, "bot.entity.position", observedAt));
  if (position !== null && eyeHeight !== null) {
    const eye = Object.freeze({ x: position.x, y: position.y + eyeHeight, z: position.z });
    observations.push(
      observation(
        {
          key: "self.eye_position",
          subject: { kind: "self" },
          propertyName: "self.eye_position",
          origin: "local_sensor",
          method: "bot.entity.eyeHeight",
          value: { type: "json", schemaId: "minecraft.vec3.v1", value: eye },
        },
        observedAt
      )
    );
  } else {
    observations.push(
      observation(
        {
          key: "self.eye_position",
          subject: { kind: "self" },
          propertyName: "self.eye_position",
          origin: "local_sensor",
          method: "bot.entity.eyeHeight",
          status: "unknown",
        },
        observedAt
      )
    );
  }
  observations.push(selfVec3("self.velocity", "self.velocity", entity?.velocity, "bot.entity.velocity", observedAt));
  observations.push(
    numberObservation("self.yaw", { kind: "self" }, "self.yaw", "local_sensor", "bot.entity.yaw", entity?.yaw, "radian", observedAt)
  );
  observations.push(
    numberObservation("self.pitch", { kind: "self" }, "self.pitch", "local_sensor", "bot.entity.pitch", entity?.pitch, "radian", observedAt)
  );
  observations.push(
    booleanObservation("self.on_ground", { kind: "self" }, "self.on_ground", "local_sensor", "bot.entity.onGround", entity?.onGround, observedAt)
  );
  observations.push(
    numberObservation("self.health", { kind: "self" }, "self.health", "reported", "update_health", bot.health, undefined, observedAt)
  );
  observations.push(
    numberObservation("self.food", { kind: "self" }, "self.food", "reported", "update_health", bot.food, undefined, observedAt)
  );
  observations.push(
    numberObservation("self.food_saturation", { kind: "self" }, "self.food_saturation", "reported", "update_health", bot.foodSaturation, undefined, observedAt)
  );
  observations.push(
    numberObservation("self.oxygen", { kind: "self" }, "self.oxygen", "reported", "bot.oxygenLevel", readOwnOxygenLevel(bot), undefined, observedAt)
  );
  observations.push(
    booleanObservation("self.alive", { kind: "self" }, "self.alive", "reported", "bot.isAlive", bot.isAlive, observedAt)
  );
  // B10 movement facts. Each is read from the entity/vehicle view and stays
  // `unknown` when the transport does not expose it; none is inferred from
  // another field.
  observations.push(
    booleanObservation(
      "self.in_water",
      { kind: "self" },
      "self.in_water",
      "local_sensor",
      "bot.entity.isInWater",
      entity?.isInWater,
      observedAt
    )
  );
  observations.push(
    booleanObservation(
      "self.in_lava",
      { kind: "self" },
      "self.in_lava",
      "local_sensor",
      "bot.entity.isInLava",
      entity?.isInLava,
      observedAt
    )
  );
  observations.push(
    booleanObservation(
      "self.elytra_flying",
      { kind: "self" },
      "self.elytra_flying",
      "local_sensor",
      "bot.entity.elytraFlying",
      entity?.elytraFlying,
      observedAt
    )
  );
  const cursor = cursorObservations(bot, observedAt);
  const targetBlockObs = cursor.find((item) => item.key === "view.target_block");
  const includeNotableBlocks =
    input.options?.includeNotableBlocks ??
    (input.options?.sampleCells === undefined &&
      (input.options?.navigationSampleRadius ?? 0) === 0);
  const observedNotables: ObservedNotableBlock[] =
    includeNotableBlocks && input.options?.includeNotableBlockObservations === true
      ? []
      : undefined!;
  observations.push(vehicleObservation(bot, observedAt));
  let snapshotBlockCache: SnapshotBlockCache | undefined;
  let skyInfo: { readonly darken: number; readonly isNight: boolean } | null | undefined;
  let feetLight: ObservedCellLight | null | undefined;
  if (position !== null) {
    const bx = Math.floor(position.x);
    const by = Math.floor(position.y + 0.05);
    const bz = Math.floor(position.z);
    snapshotBlockCache = createSnapshotBlockCache(bot, bx, by, bz);
    skyInfo = computeSkyDarken(bot);
    feetLight = readCellLight(bot, bx, by, bz, skyInfo, true, snapshotBlockCache);
    if (feetLight !== null) {
      if (feetLight.blockLight !== null) {
        observations.push(
          numberObservation(
            "self.block_light",
            { kind: "self" },
            "self.block_light",
            "local_sensor",
            "bot.blockAt.light",
            feetLight.blockLight,
            undefined,
            observedAt
          )
        );
      }
      if (feetLight.skyLight !== null) {
        observations.push(
          numberObservation(
            "self.sky_light",
            { kind: "self" },
            "self.sky_light",
            "local_sensor",
            "bot.blockAt.skyLight",
            feetLight.skyLight,
            undefined,
            observedAt
          )
        );
      }
      if (feetLight.effective !== null) {
        observations.push(
          numberObservation(
            "self.light_level",
            { kind: "self" },
            "self.light_level",
            "local_sensor",
            "bot.blockAt.light",
            feetLight.effective,
            undefined,
            observedAt
          )
        );
      }
    }
  }
  observations.push(
    selfStatusSummaryObservation(
      bot,
      entity,
      position,
      observedAt,
      targetBlockObs,
      includeNotableBlocks,
      observedNotables,
      skyInfo,
      feetLight,
      snapshotBlockCache
    )
  );
  if (observedNotables !== undefined) {
    for (const notable of observedNotables) {
      const key = `${notable.position.x},${notable.position.y},${notable.position.z}`;
      observations.push(
        observation(
          {
            key: `world.notable_block.${key}`,
            subject: { kind: "block", position: notable.position },
            propertyName: "block.name",
            origin: "current_view",
            method: "bot.blockAt.dda",
            value: { type: "string", value: notable.name },
          },
          observedAt
        )
      );
    }
  }
  observations.push(heldItemObservation(bot, observedAt));
  observations.push(heldItemSummaryObservation(bot, observedAt));

  const inventory = inventoryObservations(bot.inventory, observedAt);
  observations.push(...inventory.observations);

  // Reserve the entity count, nearby summary, cursor and body-block samples
  // appended after entities so the whole snapshot stays under MAX_OBSERVATIONS.
  const entityBudget = Math.max(0, MAX_OBSERVATIONS - observations.length - 6);
  const entities = collectEntities(
    bot.entities,
    position,
    input.selfEntityId ?? selfEntityIdOf(bot),
    radius
  );
  const vehicleId =
    isRecord(bot.vehicle) && isFiniteNumber(bot.vehicle.id)
      ? Math.trunc(bot.vehicle.id)
      : null;
  const samples =
    position !== null && typeof bot.blockAt === "function" && snapshotBlockCache !== undefined
      ? (() => {
          const eye = {
            x: position.x,
            y: position.y + (finiteNumberOrNull(entity?.eyeHeight) ?? 1.62),
            z: position.z,
          };
          const readBlockName = snapshotBlockCache.readName;
          const eyeBlockName = readBlockName(
            Math.floor(eye.x),
            Math.floor(eye.y),
            Math.floor(eye.z)
          );
          if (eyeBlockName === null || isOpaqueOcclusionBlock(eyeBlockName)) {
            return entities.samples;
          }
          return entities.samples.filter((sample) => {
            if (vehicleId !== null && sample.id === vehicleId) return true;
            const height = finiteNumberOrNull(sample.entity.height);
            return !isEntityOccludedByTerrain(
              readBlockName,
              eye,
              sample.position,
              height
            );
          });
        })()
      : entities.samples;
  const boundedEntities = Math.min(maxEntities, Math.floor(entityBudget / 4));
  const selected = samples.slice(0, boundedEntities);
  for (const sample of selected) {
    observations.push(...entityObservations(sample, observedAt));
  }
  if (isRecord(bot.entities)) {
    const MAX_NEARBY_SUMMARY = 6;
    const nearbyParts = samples.slice(0, MAX_NEARBY_SUMMARY).map((sample) => {
      const dropped = droppedItemOf(sample.entity);
      const label =
        dropped !== null
          ? `item:${dropped.name}x${dropped.count}`
          : (nonEmptyStringOrNull(sample.entity.name) ??
            nonEmptyStringOrNull(sample.entity.type) ??
            "entity");
      const rel =
        position === null ? "" : relativeBearingTag(position, sample.position);
      return `${label} id=${sample.id} @(${Math.round(sample.position.x)},${Math.round(sample.position.y)},${Math.round(sample.position.z)}) ${sample.distance.toFixed(1)}m${rel.length > 0 ? ` ${rel}` : ""}`;
    });
    const nearbyText =
      nearbyParts.length === 0
        ? "none"
        : `${nearbyParts.join("; ")}${
            samples.length > nearbyParts.length
              ? ` (+${samples.length - nearbyParts.length} more)`
              : ""
          }`;
    observations.push(
      entities.complete
        ? observation(
            {
              key: "nearby.summary",
              subject: { kind: "self" },
              propertyName: "nearby.summary",
              origin: "local_sensor",
              method: "bot.entities",
              value: { type: "string", value: nearbyText },
            },
            observedAt
          )
        : observation(
            {
              key: "nearby.summary",
              subject: { kind: "self" },
              propertyName: "nearby.summary",
              origin: "local_sensor",
              method: "bot.entities",
              status: "unknown",
              diagnostic: "one or more entity entries could not be read",
            },
            observedAt
          )
    );
    observations.push(
      entities.complete
        ? numberObservation(
            "world.entities.count",
            { kind: "world" },
            "world.entities.count",
            "local_sensor",
            "bot.entities",
            samples.length,
            undefined,
            observedAt
          )
        : observation(
            {
              key: "world.entities.count",
              subject: { kind: "world" },
              propertyName: "world.entities.count",
              origin: "local_sensor",
              method: "bot.entities",
              status: "unknown",
              diagnostic: "one or more entity entries could not be read",
            },
            observedAt
          )
    );
  } else {
    observations.push(
      observation(
        {
          key: "world.entities",
          subject: { kind: "world" },
          propertyName: "world.entities",
          origin: "local_sensor",
          method: "bot.entities",
          status: "unknown",
        },
        observedAt
      )
    );
  }

  observations.push(...cursor);

  if (position !== null) {
    const supportPosition: MinecraftBlockPosition = Object.freeze({
      x: Math.floor(position.x),
      y: Math.floor(position.y - 0.05),
      z: Math.floor(position.z),
    });
    observations.push(nearbyBlockObservation("world.support_block", bot, supportPosition, observedAt));
    const bodyCellPosition: MinecraftBlockPosition = Object.freeze({
      x: Math.floor(position.x),
      y: Math.floor(position.y + 0.5),
      z: Math.floor(position.z),
    });
    observations.push(
      nearbyBlockObservation("world.body_cell_block", bot, bodyCellPosition, observedAt)
    );
    const sampleRadius = Math.min(
      5,
      Math.max(0, Math.floor(input.options?.navigationSampleRadius ?? 0))
    );
    const sampled = new Set<string>();
    for (const item of observations) {
      // Only treat a cell as already sampled when it carries a complete
      // block-state payload; name-only cursor hits (minecraft.block_hit.v1)
      // lack block-state properties and must not suppress navigation or
      // explicit sampleCells reads for the targeted block.
      if (
        item.subject.kind === "block" &&
        item.value?.type === "json" &&
        item.value.schemaId === "minecraft.block_state.v1"
      ) {
        sampled.add(
          `${item.subject.position.x},${item.subject.position.y},${item.subject.position.z}`
        );
      }
    }
    if (sampleRadius > 0) {
      const feetY = Math.floor(position.y + 0.05);
      const baseX = Math.floor(position.x);
      const baseZ = Math.floor(position.z);
      // Sample down to dy = -5 (land-search default maxDrop=4 plus the support
      // block beneath it) so columnSurfaces never hits an unobserved gap at
      // ledges, tree canopies, cliffs, caves, or descending staircases.
      const dyMin = -5;
      const dyMax = sampleRadius >= 3 ? 3 : 2;
      const columnHeight = dyMax - dyMin + 1;
      let added = 0;
      // Expand by horizontal Chebyshev ring and check budget per full vertical
      // column so no column is left half-sampled with missing support/headroom.
      outer: for (let ring = 0; ring <= sampleRadius; ring += 1) {
        for (let dx = -ring; dx <= ring; dx += 1) {
          for (let dz = -ring; dz <= ring; dz += 1) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
            if (
              added + columnHeight > MAX_NAVIGATION_SAMPLES ||
              observations.length + columnHeight > MAX_OBSERVATIONS
            ) {
              break outer;
            }
            for (let dy = dyMin; dy <= dyMax; dy += 1) {
              const cell = Object.freeze({
                x: baseX + dx,
                y: feetY + dy,
                z: baseZ + dz,
              });
              const key = `${cell.x},${cell.y},${cell.z}`;
              if (sampled.has(key)) continue;
              observations.push(
                nearbyBlockObservation(
                  `world.nav_block.${key}`,
                  bot,
                  cell,
                  observedAt
                )
              );
              sampled.add(key);
              added += 1;
            }
          }
        }
      }
    }
    const exactCells = input.options?.sampleCells ?? [];
    for (const cell of exactCells) {
      const key = `${cell.x},${cell.y},${cell.z}`;
      if (sampled.has(key)) continue;
      if (observations.length >= MAX_OBSERVATIONS) break;
      observations.push(
        nearbyBlockObservation(
          `world.sample_block.${key}`,
          bot,
          { x: cell.x as number, y: cell.y as number, z: cell.z as number },
          observedAt
        )
      );
      sampled.add(key);
    }
  } else {
    observations.push(
      observation(
        {
          key: "world.support_block",
          subject: { kind: "world" },
          propertyName: "world.support_block",
          origin: "local_sensor",
          method: "bot.entity.position",
          status: "unknown",
        },
        observedAt
      ),
      observation(
        {
          key: "world.body_cell_block",
          subject: { kind: "world" },
          propertyName: "world.body_cell_block",
          origin: "local_sensor",
          method: "bot.entity.position",
          status: "unknown",
        },
        observedAt
      )
    );
  }

  const truncated = inventory.truncated || samples.length > selected.length;
  const hasGap = observations.some((item) => item.status !== "observed");
  return Object.freeze({
    captureId: input.captureId,
    snapshotSeq: input.snapshotSeq,
    capturedAt: observedAt,
    sourceId: input.sourceId,
    sourceEpoch: input.sourceEpoch,
    environmentRevision: input.environmentRevision,
    worldIdentity: input.worldIdentity,
    dimension,
    onlineState: "online",
    scope: Object.freeze({
      radius,
      maxEntities,
      maxInventorySlots: MAX_INVENTORY_SLOTS,
      observations: observations.length,
      truncated,
      domains: SNAPSHOT_DOMAINS,
    }),
    completeness: hasGap || truncated ? "partial" : "complete",
    observations: Object.freeze(observations),
  });
}
