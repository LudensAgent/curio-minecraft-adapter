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
  findCrystalEnclosureBarrier,
  findDirectPathBarrier,
  findEntityTerrainOccluder,
  formatBlockLabelWithState,
  hasStateLabelAnnotation,
  isBlockVisuallyObserved,
  isCaveVineBlock,
  isEntityOccludedByTerrain,
  isOpaqueOcclusionBlock,
  isTallBarrierBlock,
  partialFlowingLavaHeight,
  readCaveVineBerriesState,
  readOpenBlockState,
  type MinecraftEntityPathBarrier,
} from "./blocks.ts";
import { formatLeashHolderTarget } from "./leash.ts";
import {
  buildCarriedEdibleEntry,
  formatCraftableMushroomStewFragment,
  summarizeCarriedEdibleItems,
  type MinecraftCarriedEdibleItem,
} from "./food.ts";
import { isContainerAnchorBlock, STATION_BLOCKS } from "../spatial/semantics.ts";
import {
  enchantmentLabelsOf,
  formatEnchantmentBracket,
} from "../inventory/workstation-protocol.ts";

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
  /**
   * For the requested entity ID, true means tracked and valid, false means
   * absent or invalid in the live table, and null means tracking is unavailable.
   */
  readonly checkedEntityTracked?: boolean | null;
  /** Ranged preflight for one requested entity. Hidden entities expose no position or velocity. */
  readonly shotTarget?: {
    readonly outOfRange: boolean;
    readonly occluded: boolean;
    readonly occludedBy?: MinecraftEntityPathBarrier;
    readonly height?: number;
    /** Mineflayer reports velocity in blocks per server tick. */
    readonly velocity?: MinecraftVec3;
  };
  readonly heldCrossbow?: "uncharged" | "arrow" | "other" | "unknown";
  readonly scope: MinecraftSnapshotScope;
  readonly completeness: MinecraftSnapshotCompleteness;
  readonly observations: readonly MinecraftObservation[];
}

export interface MinecraftSnapshotOptions {
  /** Preserve the normal terrain filter while checking one explicitly selected ranged target. */
  readonly shootTargetId?: number;
  /** Check one non-negative integer entity ID in the transport table, independently of visibility. */
  readonly checkEntityTrackedId?: number;
  /** Include effective max health and classify carried food from the live game registry. */
  readonly includePlayerStatus?: boolean;
  /** Local Euclidean sampling radius in blocks. Defaults to 16 (max 64). */
  readonly radius?: number;
  /** Maximum nearby entities sampled. Defaults to 24 (max 128). */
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
   * Exact integer block cells the caller has verified by 3D DDA from the
   * current eye pose (at most 128). Recorded as `current_view` evidence for
   * both confirmed empty air and visible block materials and states.
   */
  readonly verifiedViewCells?: readonly MinecraftBlockPosition[];
  /**
   * When false, omits the bounded 8-block notable-block scan from
   * `self.status_summary` to keep internal action/navigation/spatial captures
   * free of synchronous 3D blockAt loops. Defaults to true for plain status
   * snapshots and false for explicit cell samples or navigation sampling.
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
  readonly registry?: unknown;
  readonly entity?: unknown;
  readonly health?: unknown;
  readonly food?: unknown;
  readonly foodSaturation?: unknown;
  readonly oxygenLevel?: unknown;
  readonly experience?: unknown;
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
  readonly spawnPoint?: unknown;
  readonly isRaining?: unknown;
  readonly thunderState?: unknown;
  readonly world?: unknown;
  blockAt?(position: MinecraftBlockPosition, extraInfos?: boolean): unknown;
  blockAtCursor?(maxDistance?: number): unknown;
  entityAtCursor?(maxDistance?: number): unknown;
}

export interface MinecraftLastDeathItem {
  readonly count: number;
  readonly equipmentLike: boolean;
}

export type MinecraftLastDeathInventoryState =
  | "pending"
  | "retained"
  | "dropped"
  | "empty";

export interface MinecraftLastDeathFact {
  readonly position: MinecraftBlockPosition;
  readonly dimension: string;
  readonly diedAt: number;
  readonly preDeathInventory?: string;
  readonly preDeathItems?: ReadonlyMap<string, MinecraftLastDeathItem>;
  readonly inventoryState?: MinecraftLastDeathInventoryState;
}

/**
 * Reads carried item totals from player inventory slots (armor/main/hotbar/offhand,
 * indices 5..45). Returns `null` when the inventory array is unreadable so callers
 * never treat an unobserved inventory as empty.
 */
export function readCarriedInventoryCounts(
  bot: MinecraftSnapshotBotView
): Map<string, MinecraftLastDeathItem> | null {
  const inventory = recordOf(bot.inventory);
  const slots = inventory?.slots;
  if (!Array.isArray(slots)) return null;
  const upper = Math.min(slots.length, 46);
  const grouped = new Map<string, { count: number; equipmentLike: boolean }>();
  for (let index = 5; index < upper; index += 1) {
    const item = recordOf(slots[index]);
    if (item === null) continue;
    const name = nonEmptyStringOrNull(item.name);
    if (name === null) continue;
    const rawCount = finiteNumberOrNull(item.count);
    const count = rawCount !== null && rawCount > 0 ? Math.trunc(rawCount) : 0;
    if (count <= 0) continue;
    const maxDurability = finiteNumberOrNull(item.maxDurability);
    const equipmentLike =
      (maxDurability !== null && maxDurability > 0) || item.stackSize === 1;
    const existing = grouped.get(name);
    if (existing !== undefined) {
      existing.count += count;
      existing.equipmentLike = existing.equipmentLike || equipmentLike;
    } else {
      grouped.set(name, { count, equipmentLike });
    }
  }
  return grouped;
}

/** Formats grouped carried/missing item counts, prioritizing equipment/single-stack items. */
export function formatInventorySummaryList(
  items: ReadonlyMap<string, MinecraftLastDeathItem>
): string | undefined {
  if (items.size === 0) return undefined;
  const sorted = [...items.entries()].sort(
    ([leftName, left], [rightName, right]) =>
      Number(right.equipmentLike) - Number(left.equipmentLike) ||
      right.count - left.count ||
      (leftName < rightName ? -1 : leftName > rightName ? 1 : 0)
  );
  const head = sorted.slice(0, 6).map(([name, info]) => `${name} x${info.count}`);
  if (sorted.length > head.length) {
    head.push(`+${sorted.length - head.length} more`);
  }
  return head.join(", ");
}

function diffMissingInventory(
  preDeathItems: ReadonlyMap<string, MinecraftLastDeathItem>,
  currentItems: ReadonlyMap<string, MinecraftLastDeathItem>
): Map<string, MinecraftLastDeathItem> {
  const missing = new Map<string, MinecraftLastDeathItem>();
  for (const [name, info] of preDeathItems) {
    const missingCount = info.count - (currentItems.get(name)?.count ?? 0);
    if (missingCount > 0) {
      missing.set(name, { count: missingCount, equipmentLike: info.equipmentLike });
    }
  }
  return missing;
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
  /** Owner-tracked leash links from leashed entity id to holder entity id. */
  readonly leashHolders?: ReadonlyMap<number, number>;
  /** Server-confirmed personal respawn point (bed or respawn anchor) when observed in this session. */
  readonly personalRespawn?: {
    readonly position: MinecraftBlockPosition;
    readonly dimension: string;
  } | null;
  /** Most recent observed death in the current online connection, surfaced for a bounded 5-minute TTL. */
  readonly lastDeath?: MinecraftLastDeathFact | null;
  /**
   * Owner-tracked sustained shield guard posture when connected:
   * `true` = raised/blocking, `false` = lowered, `null` = unconfirmed after a failed release,
   * `undefined` = not supplied by the caller (omit posture claims).
   */
  readonly shieldBlocking?: boolean | null;
  /** Owner-tracked sustained jump posture; null means release was unconfirmed. */
  readonly floating?: boolean | null;
  readonly deflecting?: boolean | null;
  /** Why a non-online capture has no world view; defaults to offline. */
  readonly unavailableReason?: "starting" | "closing" | "offline";
  /**
   * True after a dimension switch (`game` packet) until the destination
   * dimension's first `spawn`/`forcedMove` position packet settles.
   * Suppresses previous-dimension pose readings so cross-dimension
   * coordinates are never emitted under the new dimension.
   */
  readonly posePendingDimensionSync?: boolean;
  readonly options?: MinecraftSnapshotOptions;
}

const DEFAULT_RADIUS = 16;
const MAX_RADIUS = 64;
const DEFAULT_MAX_ENTITIES = 24;
const MAX_ENTITIES = 128;
const MAX_INVENTORY_SLOTS = 46;
const MAX_OBSERVATIONS = 2_000;
const MAX_NAVIGATION_SAMPLES = 1_500;
const LAST_DEATH_TTL_MS = 300_000;
const STANDING_TARGET_SNAPSHOT = Symbol("standing target snapshot");
// A radius of 2.5 cells spans five columns per axis and up to seven floor/body/head layers.
const MAX_STANDING_TARGET_SAMPLES = 5 * 5 * 7;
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

/**
 * Read the normalized potion effect id from an item's NBT, e.g.
 * `minecraft:water_breathing` becomes `water_breathing`. Accepts the
 * prismarine-nbt compound shape and simplified `{ Potion: ... }` shapes.
 * Returns null when the item carries no readable potion effect.
 */
export function potionEffectOf(item: unknown): string | null {
  const record = recordOf(item);
  const nbt = record === null ? null : recordOf(record.nbt);
  if (nbt === null) return null;
  const container = recordOf(nbt.value) ?? nbt;
  const raw = container.Potion;
  const value = recordOf(raw)?.value ?? raw;
  if (typeof value !== "string") return null;
  const normalized = value.replace(/^minecraft:/, "").trim();
  return normalized.length > 0 ? normalized : null;
}

function effectiveEntityAttribute(
  entity: Record<string, unknown> | null,
  name: string,
  min: number,
  max: number
): number | null {
  const attributes = recordOf(entity?.attributes);
  const key = `generic.${name}`;
  const attribute = recordOf(attributes?.[`minecraft:${key}`] ?? attributes?.[key]);
  if (!attribute || !isFiniteNumber(attribute.value) || !Array.isArray(attribute.modifiers)) return null;

  // Java applies multiply_base to the base after all additions, regardless of packet order.
  let base = attribute.value;
  let baseMultiplier = 1;
  let totalMultiplier = 1;
  for (const modifier of attribute.modifiers) {
    if (!isRecord(modifier) || !isFiniteNumber(modifier.amount)) return null;
    if (modifier.operation === 0) base += modifier.amount;
    else if (modifier.operation === 1) baseMultiplier += modifier.amount;
    else if (modifier.operation === 2) totalMultiplier *= 1 + modifier.amount;
    else return null;
  }
  return Math.max(min, Math.min(max, base * baseMultiplier * totalMultiplier));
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

export interface MountedVehicleState {
  readonly record: Record<string, unknown>;
  readonly id: number;
  readonly name: string | null;
  readonly type: string | null;
  readonly position: MinecraftVec3 | null;
  readonly velocity: MinecraftVec3 | null;
}

/**
 * Reads the active mounted vehicle when present and valid.
 * While mounted on Java 1.20.1, the server broadcasts position updates for the
 * vehicle entity while Mineflayer leaves `bot.entity.position` frozen at the
 * pre-mount pose, so mounted pose readers prefer this position.
 */
export function readMountedVehicle(bot: {
  readonly vehicle?: unknown;
  readonly entity?: unknown;
}): MountedVehicleState | null {
  const raw = bot.vehicle === undefined ? recordOf(bot.entity)?.vehicle : bot.vehicle;
  const record = recordOf(raw);
  if (record === null || record.isValid === false) return null;
  const id = finiteNumberOrNull(record.id);
  if (id === null || !Number.isInteger(id)) return null;
  return {
    record,
    id,
    name: nonEmptyStringOrNull(record.name),
    type: nonEmptyStringOrNull(record.type),
    position: vec3OrNull(record.position),
    velocity: vec3OrNull(record.velocity),
  };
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
  // Mineflayer only sets bot.vehicle after the first mount. The player entity
  // starts with an explicit null vehicle in the locked SDK.
  const vehicle = bot.vehicle === undefined ? recordOf(bot.entity)?.vehicle : bot.vehicle;
  if (vehicle === undefined) {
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

function inventorySlotIndex(value: unknown): number | null {
  const slot = finiteNumberOrNull(value);
  return slot !== null && Number.isInteger(slot) && slot >= 0 && slot <= 45 ? slot : null;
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
  const slotIndex = inventorySlotIndex(record?.slot);
  const enchanted = record?.enchants;
  const enchantLabels = enchantmentLabelsOf(enchanted);
  const customName = nonEmptyStringOrNull(record?.customName);
  const potion = potionEffectOf(held);
  return observation(
    {
      ...base,
      value: {
        type: "json",
        schemaId: "minecraft.inventory_slot.v1",
        value: {
          name,
          count,
          ...(slotIndex === null ? {} : { slot: slotIndex }),
          ...(durabilityUsed === null ? {} : { durabilityUsed }),
          ...(maxDurability === null ? {} : { maxDurability }),
          ...(Array.isArray(enchanted) && enchanted.length > 0
            ? { enchanted: enchanted.length }
            : {}),
          ...(enchantLabels !== null && enchantLabels.length > 0
            ? { enchants: enchantLabels }
            : {}),
          ...(customName === null ? {} : { customName }),
          ...(potion === null ? {} : { potion }),
        },
      },
    },
    observedAt
  );
}

/**
 * Head armor fact used by the hostile-approach watch to distinguish a carved
 * pumpkin from an unprotected gaze. A readable empty slot is reported as
 * `empty`; an unreadable slot stays `unknown` instead of being fabricated.
 */
function headEquipmentObservation(
  bot: MinecraftSnapshotBotView,
  observedAt: number
): MinecraftObservation {
  const key = "self.equipment.head";
  const base = {
    key,
    subject: { kind: "self" as const },
    propertyName: key,
    origin: "local_sensor" as const,
    method: "bot.inventory.slots[5]",
  };
  const slots = recordOf(bot.inventory)?.slots;
  if (!Array.isArray(slots)) {
    return observation({ ...base, status: "unknown" }, observedAt);
  }
  const head = recordOf(slots[5]);
  const name = head === null ? null : nonEmptyStringOrNull(head.name);
  if (name === null) {
    return slots[5] === null || slots[5] === undefined
      ? observation({ ...base, value: { type: "string", value: "empty" } }, observedAt)
      : observation({ ...base, status: "unknown" }, observedAt);
  }
  return observation(
    { ...base, value: { type: "string", value: normalizeEntityName(name) } },
    observedAt
  );
}

function heldItemDetails(
  name: string,
  durability: string | undefined,
  blockingLabel: string | undefined,
  potion?: string | null
): string {
  const details = [potion, durability, name === "shield" ? blockingLabel : undefined]
    .filter((detail) => detail !== undefined && detail !== null)
    .join(", ");
  return details === "" ? "" : ` (${details})`;
}

/** Human-readable main-hand summary for the State Snapshot slot. */
function heldItemSummaryObservation(
  bot: MinecraftSnapshotBotView,
  observedAt: number,
  blockingLabel: string | undefined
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
    const offHandSuffix = readOffHandSummarySuffix(bot, blockingLabel);
    return observation(
      { ...base, value: { type: "string", value: `empty (bare hand)${offHandSuffix}` } },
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
      ? `durability ${Math.max(0, maxDurability - durabilityUsed)}/${maxDurability}`
      : undefined;
  const details = heldItemDetails(name, durability, blockingLabel, potionEffectOf(held));
  const slotIndex = inventorySlotIndex(record?.slot);
  const slot = slotIndex === null ? "" : ` [s${slotIndex}, in inventory]`;
  const offHandSuffix = readOffHandSummarySuffix(bot, blockingLabel);
  return observation(
    { ...base, value: { type: "string", value: `${name} x${count}${details}${slot}${offHandSuffix}` } },
    observedAt
  );
}

function readOffHandSummarySuffix(bot: MinecraftSnapshotBotView, blockingLabel: string | undefined): string {
  const inventoryRecord = recordOf(bot.inventory);
  if (inventoryRecord === null || !Array.isArray(inventoryRecord.slots)) {
    return "";
  }
  if (inventoryRecord.slots.length <= 45) return "";
  const offHand = inventoryRecord.slots[45];
  if (offHand === null || offHand === undefined) {
    return "; off-hand: empty";
  }
  const rec = recordOf(offHand);
  const offName = rec === null ? null : nonEmptyStringOrNull(rec.name);
  const offCount = rec === null ? null : finiteNumberOrNull(rec.count);
  if (offName === null || offCount === null) return "";
  const offUsed = finiteNumberOrNull(rec?.durabilityUsed);
  const offMax = finiteNumberOrNull(rec?.maxDurability);
  const offDur =
    offUsed !== null && offMax !== null && offMax > 0
      ? `durability ${Math.max(0, offMax - offUsed)}/${offMax}`
      : undefined;
  return `; off-hand: ${offName} x${offCount}${heldItemDetails(offName, offDur, blockingLabel, potionEffectOf(offHand))}`;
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
export function createSnapshotBlockCache(
  bot: MinecraftSnapshotBotView,
  originX: number,
  originY: number,
  originZ: number
): SnapshotBlockCache {
  const minX = originX - 9;
  const minY = originY - 7;
  const minZ = originZ - 9;
  const spanXZ = 19;
  const spanY = 14;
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
        raw = bot.blockAt!(new Vec3(x, y, z), false);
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
      raw = bot.blockAt!(new Vec3(x, y, z), false);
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

function readBlockPropsSafe(block: unknown): Readonly<Record<string, unknown>> | null {
  if (!isRecord(block) || typeof block.getProperties !== "function") return null;
  try {
    const props: unknown = (block.getProperties as () => unknown)();
    return isRecord(props) ? props : null;
  } catch {
    return null;
  }
}

/** A missing level is unknown, including on a block whose name is water or lava. */
export function readFluidLevel(block: unknown): number | null {
  const raw = readBlockPropsSafe(block)?.level;
  const level = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
  return finiteNumberOrNull(level) ?? (isRecord(block) ? finiteNumberOrNull(block.metadata) : null);
}

/** A known opaque neighbor on every face rules out sight, except from inside the target. */
export function createBlockEnclosureCheck(
  readName: SnapshotBlockCache["readName"],
  eye: MinecraftVec3,
  readProperties?: (x: number, y: number, z: number) => Readonly<Record<string, unknown>> | null
): (target: MinecraftBlockPosition) => boolean {
  const eyeX = Math.floor(eye.x);
  const eyeY = Math.floor(eye.y);
  const eyeZ = Math.floor(eye.z);
  const sealsFace = (x: number, y: number, z: number, fromAbove: boolean) => {
    const name = readName(x, y, z);
    if (name === null) return false;
    const props = readProperties === undefined ? null : readProperties(x, y, z);
    if (!isOpaqueOcclusionBlock(name, readProperties === undefined ? undefined : () => props)) {
      return false;
    }
    if (
      !fromAbove &&
      readProperties !== undefined &&
      partialFlowingLavaHeight(name, props, readName(x, y + 1, z)) !== null
    ) {
      return false;
    }
    return true;
  };
  return ({ x, y, z }) =>
    (x !== eyeX || y !== eyeY || z !== eyeZ) &&
    sealsFace(x + 1, y, z, false) && sealsFace(x - 1, y, z, false) &&
    sealsFace(x, y + 1, z, true) && sealsFace(x, y - 1, z, false) &&
    sealsFace(x, y, z + 1, false) && sealsFace(x, y, z - 1, false);
}

export function isFluidVisuallyObserved(
  readName: SnapshotBlockCache["readName"],
  eye: MinecraftVec3,
  target: MinecraftBlockPosition,
  readProperties?: (x: number, y: number, z: number) => Readonly<Record<string, unknown>> | null
): boolean {
  const x = Math.floor(eye.x);
  const y = Math.floor(eye.y);
  const z = Math.floor(eye.z);
  const origin = readName(x, y, z);
  if (origin === null) return false;
  // The block ray skips its starting voxel. An opaque eye cell can expose only itself.
  if (isOpaqueOcclusionBlock(
    origin,
    readProperties === undefined ? undefined : () => readProperties(x, y, z)
  )) return target.x === x && target.y === y && target.z === z;
  return isBlockVisuallyObserved(readName, eye, target, readProperties);
}

function observedBlockLabel(name: string, block: unknown): string {
  const props = name === "water" || name === "lava"
    ? { level: readFluidLevel(block) }
    : readBlockPropsSafe(block);
  return formatBlockLabelWithState(name, props);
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
export function readOwnXpLevel(bot: unknown): number | null {
  const experience = recordOf(recordOf(bot)?.experience);
  const level = finiteNumberOrNull(experience?.level);
  if (level === null || level < 0) return null;
  return Math.trunc(level);
}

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

const MINECRAFT_DAY_TICKS = 24_000;
const STATUS_SUMMARY_TIME_TICK_BUCKET = 100;
const NIGHT_COUNTDOWN_WINDOW_TICKS = 2_400;
const CLEAR_BED_SLEEP_START_TICK = 12_542;
const RAIN_BED_SLEEP_START_TICK = 12_010;
const CLEAR_SURFACE_DARK_START_TICK = 13_188;
const RAIN_SURFACE_DARK_START_TICK = 12_969;
const TICKS_PER_REAL_MINUTE = 1_200;
const WEATHER_SKY_DARKEN_FACTOR = 11 / 16;
const SURFACE_DARK_SKY_DARKEN_MIN = 8;
const RESPAWN_DISTANCE_MIN_M = 32;
const BED_CARRIED_DISTANCE_MIN_M = 48;

type ObservedDaylightPhase = "day" | "dusk" | "night" | "dawn";

interface ObservedWorldDaylight {
  readonly daylight: ObservedDaylightPhase | null;
  readonly timeOfDayTicks: number | null;
  readonly weather: "clear" | "rain" | "thunder" | null;
}

function readObservedWorldDaylight(bot: MinecraftSnapshotBotView): ObservedWorldDaylight {
  const time = recordOf(bot.time);
  const rawTimeOfDay = time === null ? null : finiteNumberOrNull(time.timeOfDay);
  let daylight: ObservedDaylightPhase | null = null;
  let timeOfDayTicks: number | null = null;
  if (rawTimeOfDay !== null) {
    const t =
      ((Math.trunc(rawTimeOfDay) % MINECRAFT_DAY_TICKS) + MINECRAFT_DAY_TICKS) %
      MINECRAFT_DAY_TICKS;
    timeOfDayTicks = t;
    if (t < 12_000) {
      daylight = "day";
    } else if (t < 13_000) {
      daylight = "dusk";
    } else if (t < 23_000) {
      daylight = "night";
    } else {
      daylight = "dawn";
    }
  } else if (time !== null && typeof time.isDay === "boolean") {
    daylight = time.isDay ? "day" : "night";
  }
  let weather: "clear" | "rain" | "thunder" | null = null;
  if (typeof bot.isRaining === "boolean") {
    if (!bot.isRaining) {
      weather = "clear";
    } else {
      const thunder = finiteNumberOrNull(bot.thunderState);
      weather = thunder !== null && thunder > 0 ? "thunder" : "rain";
    }
  }
  return { daylight, timeOfDayTicks, weather };
}

/**
 * Formats Overworld daylight phase, weather, and vanilla Java 1.20.1 transition
 * facts (bed-sleep opening and surface mob-spawning darkness) for `self.status_summary`.
 */
function formatWorldDaylightSummary(
  worldDaylight: ObservedWorldDaylight,
  dimension: string
): readonly string[] {
  if (dimension !== "overworld" && dimension !== "unknown") {
    return [];
  }
  const summary: string[] = [];
  if (worldDaylight.daylight !== null) {
    const t = worldDaylight.timeOfDayTicks;
    const tickLabel =
      t === null
        ? ""
        : `(~${Math.floor(t / STATUS_SUMMARY_TIME_TICK_BUCKET) * STATUS_SUMMARY_TIME_TICK_BUCKET}/${MINECRAFT_DAY_TICKS})`;
    summary.push(`time=${worldDaylight.daylight}${tickLabel}`);
    if (worldDaylight.weather === "thunder") {
      if (worldDaylight.daylight !== "night") {
        summary.push("bed_sleep=yes", "surface_dark=yes");
      }
    } else if (t !== null) {
      const isRain = worldDaylight.weather === "rain";
      const bedSleepStart = isRain ? RAIN_BED_SLEEP_START_TICK : CLEAR_BED_SLEEP_START_TICK;
      const surfaceDarkStart = isRain ? RAIN_SURFACE_DARK_START_TICK : CLEAR_SURFACE_DARK_START_TICK;
      const ticksToDark = surfaceDarkStart - t;
      if (worldDaylight.daylight === "day") {
        if (ticksToDark > 0 && ticksToDark <= NIGHT_COUNTDOWN_WINDOW_TICKS) {
          const mins = Math.ceil(ticksToDark / TICKS_PER_REAL_MINUTE);
          summary.push(
            ticksToDark <= TICKS_PER_REAL_MINUTE ? "night_in=<1min" : `night_in=~${mins}min`,
            `bed_sleep=no(opens ${bedSleepStart})`,
            `surface_dark=no(at ${surfaceDarkStart})`
          );
        }
      } else if (worldDaylight.daylight === "dusk") {
        if (ticksToDark > 0) {
          summary.push("night_in=<1min");
        }
        summary.push(
          t >= bedSleepStart ? "bed_sleep=yes" : `bed_sleep=no(opens ${bedSleepStart})`,
          t >= surfaceDarkStart ? "surface_dark=yes" : `surface_dark=no(at ${surfaceDarkStart})`
        );
      } else if (worldDaylight.daylight === "night" && t < surfaceDarkStart) {
        summary.push("bed_sleep=yes", `surface_dark=no(at ${surfaceDarkStart})`);
      }
    }
  }
  if (worldDaylight.weather === "rain" || worldDaylight.weather === "thunder") {
    summary.push(`weather=${worldDaylight.weather}`);
  }
  return summary;
}

interface Prismarine118LightColumn {
  readonly minY?: unknown;
  readonly sections?: unknown;
  readonly blockLightSections?: unknown;
  readonly skyLightSections?: unknown;
  readonly loadParsedLight?: unknown;
  getBlockStateId?(pos: Vec3): unknown;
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

function finiteLightOrNull(value: unknown): number | null {
  if (!isFiniteNumber(value)) return null;
  const rounded = Math.trunc(value);
  return rounded >= 0 && rounded <= 15 ? rounded : null;
}

/**
 * Computes vanilla Minecraft Java 1.20.1 Overworld `skyDarken` (0..11) from
 * `DimensionType.timeOfDay` and `Level.updateSkyBrightness`.
 */
function computeOverworldSkyDarken(
  worldDaylight: ObservedWorldDaylight
): { readonly darken: number; readonly isNight: boolean } | null {
  if (worldDaylight.daylight === null) return null;
  const t = worldDaylight.timeOfDayTicks;
  const rainFactor =
    worldDaylight.weather === "rain" || worldDaylight.weather === "thunder"
      ? WEATHER_SKY_DARKEN_FACTOR
      : 1;
  const thunderFactor =
    worldDaylight.weather === "thunder" ? WEATHER_SKY_DARKEN_FACTOR : 1;
  let daylightFactor: number;
  if (t !== null) {
    const frac = (((t / MINECRAFT_DAY_TICKS) - 0.25) % 1 + 1) % 1;
    const eased = 0.5 - Math.cos(frac * Math.PI) / 2;
    const celestialAngle = Math.fround((frac * 2 + eased) / 3);
    const cosAngle = Math.fround(
      Math.cos(Math.fround(celestialAngle * Math.fround(Math.PI * 2)))
    );
    const clampedCos = Math.max(-0.25, Math.min(0.25, cosAngle));
    daylightFactor = 0.5 + 2 * clampedCos;
  } else {
    daylightFactor = worldDaylight.daylight === "night" ? 0 : 1;
  }
  const darken = Math.max(
    0,
    Math.min(11, Math.trunc((1 - daylightFactor * rainFactor * thunderFactor) * 11))
  );
  const isNight =
    t !== null
      ? darken >= SURFACE_DARK_SKY_DARKEN_MIN
      : worldDaylight.daylight === "night";
  return { darken, isNight };
}

const MAX_LOCAL_LIGHT_RADIUS = 14;
const MAX_LOCAL_LIGHT_BFS_CELLS = 4096;
const MAX_SKY_COLUMN_TRACE = 32;
const LOCAL_LIGHT_GRID_SPAN = MAX_LOCAL_LIGHT_RADIUS * 2 + 1;
const LOCAL_LIGHT_DIRS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

const EXTRA_LIGHT_TRANSPARENT_BLOCKS: ReadonlySet<string> = new Set([
  "fire",
  "soul_fire",
  "campfire",
  "soul_campfire",
  "ice",
  "frosted_ice",
  "beacon",
  "end_rod",
  "sea_pickle",
  "amethyst_cluster",
  "large_amethyst_bud",
  "medium_amethyst_bud",
  "small_amethyst_bud",
  "brewing_stand",
  "enchanting_table",
  "ender_chest",
  "candle",
]);

const STATIC_BLOCK_LIGHT_EMISSION: Readonly<Record<string, number>> = {
  torch: 14,
  wall_torch: 14,
  end_rod: 14,
  soul_torch: 10,
  soul_wall_torch: 10,
  soul_lantern: 10,
  soul_fire: 10,
  crying_obsidian: 10,
  lantern: 15,
  glowstone: 15,
  sea_lantern: 15,
  shroomlight: 15,
  jack_o_lantern: 15,
  lava: 15,
  flowing_lava: 15,
  lava_cauldron: 15,
  fire: 15,
  beacon: 15,
  conduit: 15,
  ochre_froglight: 15,
  verdant_froglight: 15,
  pearlescent_froglight: 15,
  end_portal: 15,
  end_gateway: 15,
  nether_portal: 11,
  enchanting_table: 7,
  ender_chest: 7,
  glow_lichen: 7,
  amethyst_cluster: 5,
  magma_block: 3,
  brewing_stand: 1,
  brown_mushroom: 1,
};

const DEFAULT_LIT_BLOCK_LIGHT_EMISSION: Readonly<Record<string, number>> = {
  campfire: 15,
  soul_campfire: 10,
  redstone_torch: 7,
  redstone_wall_torch: 7,
};

const LIT_TRUE_BLOCK_LIGHT_EMISSION: Readonly<Record<string, number>> = {
  furnace: 13,
  blast_furnace: 13,
  smoker: 13,
  redstone_lamp: 15,
};

const BERRIES_BLOCK_LIGHT_EMISSION: Readonly<Record<string, number>> = {
  cave_vines: 14,
  cave_vines_plant: 14,
};

function isBlockStateBoolTrue(value: unknown): boolean {
  return value === true || value === "true";
}

function isBlockStateBoolFalse(value: unknown): boolean {
  return value === false || value === "false";
}

function isStateDependentLightBlock(name: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(DEFAULT_LIT_BLOCK_LIGHT_EMISSION, name) ||
    Object.prototype.hasOwnProperty.call(LIT_TRUE_BLOCK_LIGHT_EMISSION, name) ||
    Object.prototype.hasOwnProperty.call(BERRIES_BLOCK_LIGHT_EMISSION, name) ||
    name.endsWith("_door") ||
    name.endsWith("_trapdoor") ||
    name.endsWith("_fence_gate") ||
    name.endsWith("_slab")
  );
}

function mayEmitBlockLight(name: string | null): boolean {
  if (name === null) return false;
  return (
    Object.prototype.hasOwnProperty.call(STATIC_BLOCK_LIGHT_EMISSION, name) ||
    Object.prototype.hasOwnProperty.call(DEFAULT_LIT_BLOCK_LIGHT_EMISSION, name) ||
    Object.prototype.hasOwnProperty.call(LIT_TRUE_BLOCK_LIGHT_EMISSION, name) ||
    Object.prototype.hasOwnProperty.call(BERRIES_BLOCK_LIGHT_EMISSION, name)
  );
}

function blockLightEmission(name: string | null, rawBlock: unknown): number {
  if (name === null) return 0;
  if (Object.prototype.hasOwnProperty.call(STATIC_BLOCK_LIGHT_EMISSION, name)) {
    return STATIC_BLOCK_LIGHT_EMISSION[name]!;
  }
  if (Object.prototype.hasOwnProperty.call(DEFAULT_LIT_BLOCK_LIGHT_EMISSION, name)) {
    return isBlockStateBoolFalse(readBlockPropsSafe(rawBlock)?.lit)
      ? 0
      : DEFAULT_LIT_BLOCK_LIGHT_EMISSION[name]!;
  }
  if (Object.prototype.hasOwnProperty.call(LIT_TRUE_BLOCK_LIGHT_EMISSION, name)) {
    return isBlockStateBoolTrue(readBlockPropsSafe(rawBlock)?.lit)
      ? LIT_TRUE_BLOCK_LIGHT_EMISSION[name]!
      : 0;
  }
  if (Object.prototype.hasOwnProperty.call(BERRIES_BLOCK_LIGHT_EMISSION, name)) {
    return isBlockStateBoolTrue(readBlockPropsSafe(rawBlock)?.berries)
      ? BERRIES_BLOCK_LIGHT_EMISSION[name]!
      : 0;
  }
  return 0;
}

function isLightTransparentBlock(
  name: string,
  readProperties?: () => Record<string, unknown> | null
): boolean {
  if (EXTRA_LIGHT_TRANSPARENT_BLOCKS.has(name) || name.endsWith("_candle")) {
    return true;
  }
  return !isOpaqueOcclusionBlock(name, readProperties);
}

function verticalSkyFilterPenalty(name: string): number {
  if (
    name === "water" ||
    name === "flowing_water" ||
    name === "ice" ||
    name === "frosted_ice" ||
    name === "cobweb" ||
    name.endsWith("_leaves")
  ) {
    return 1;
  }
  return 0;
}

/**
 * Resolves a loaded prismarine-chunk 1.18+ column that uses `BitArray.readBuffer`
 * (causing chunk-local light nibble `x` to be stored at `x ^ 14`). Returns `null`
 * for unloaded chunks, synthetic bots, or columns with a non-swapped light loader.
 */
function resolveSwappedPrismarine118Column(
  bot: MinecraftSnapshotBotView,
  cx: number,
  cz: number,
  cache?: Map<string, Prismarine118LightColumn | null>
): Prismarine118LightColumn | null {
  const key = `${cx},${cz}`;
  if (cache !== undefined && cache.has(key)) {
    return cache.get(key) ?? null;
  }
  const world = bot.world;
  if (!isRecord(world) || typeof world.getColumn !== "function") {
    cache?.set(key, null);
    return null;
  }
  let column: unknown;
  try {
    column = (world.getColumn as (chunkX: number, chunkZ: number) => unknown)(cx, cz);
  } catch {
    cache?.set(key, null);
    return null;
  }
  if (!isRecord(column)) {
    cache?.set(key, null);
    return null;
  }
  const c = column as Prismarine118LightColumn;
  const swapped =
    typeof c.minY === "number" &&
    Array.isArray(c.blockLightSections) &&
    Array.isArray(c.skyLightSections) &&
    typeof c.loadParsedLight === "function" &&
    isSwappedPrismarine118LightLoader(c.loadParsedLight) &&
    typeof c.getBlockLight === "function" &&
    typeof c.getSkyLight === "function";
  const resolved = swapped ? c : null;
  cache?.set(key, resolved);
  return resolved;
}

function readSwappedColumnLightAt(
  c: Prismarine118LightColumn,
  x: number,
  y: number,
  z: number
): { readonly blockLight: number | null; readonly skyLight: number | null } {
  const minY = c.minY as number;
  if (Array.isArray(c.sections)) {
    const sectionIdx = (y - minY) >> 4;
    if (sectionIdx < 0 || sectionIdx >= c.sections.length) {
      return { blockLight: null, skyLight: null };
    }
  }
  const blockSections = c.blockLightSections as readonly unknown[];
  const skySections = c.skyLightSections as readonly unknown[];
  const hasLoadedLight =
    blockSections.some((section) => section != null) ||
    skySections.some((section) => section != null);
  if (!hasLoadedLight) {
    return { blockLight: null, skyLight: null };
  }
  const pos = new Vec3((x & 15) ^ 14, y, z & 15);
  try {
    return {
      blockLight: finiteLightOrNull(c.getBlockLight!(pos)),
      skyLight: finiteLightOrNull(c.getSkyLight!(pos)),
    };
  } catch {
    return { blockLight: null, skyLight: null };
  }
}

/**
 * Work around prismarine-chunk 1.18+ `loadParsedLight`, which decodes raw
 * 2048-byte Minecraft light nibble sections via `BitArray.readBuffer`
 * (big-endian 64-bit words), reversing the 8 bytes of every 16-block X row so
 * chunk-local `x` is stored at `x ^ 14`. Self-disables automatically if an
 * upstream chunk column stops using `readBuffer` or on synthetic test bots.
 */
function readPrismarine118Light(
  bot: MinecraftSnapshotBotView,
  x: number,
  y: number,
  z: number,
  columnCache?: Map<string, Prismarine118LightColumn | null>
): { readonly blockLight: number | null; readonly skyLight: number | null } | null {
  const c = resolveSwappedPrismarine118Column(bot, x >> 4, z >> 4, columnCache);
  return c === null ? null : readSwappedColumnLightAt(c, x, y, z);
}

/**
 * Returns true when every loaded chunk section within `radius` of `(ox, oy, oz)`
 * is provably free of stored block light and light-emitting blocks, allowing open-air
 * night snapshots to skip the local block-light BFS in O(sections).
 */
function canPruneLocalBlockLightBfs(
  bot: MinecraftSnapshotBotView,
  ox: number,
  oy: number,
  oz: number,
  radius: number,
  columnCache: Map<string, Prismarine118LightColumn | null>,
  blocksByStateId: Record<number, { readonly name?: unknown }> | null
): boolean {
  if (blocksByStateId === null) return false;
  const originCol = resolveSwappedPrismarine118Column(bot, ox >> 4, oz >> 4, columnCache);
  if (originCol === null || !Array.isArray(originCol.sections)) return false;
  const minCx = (ox - radius) >> 4;
  const maxCx = (ox + radius) >> 4;
  const minCz = (oz - radius) >> 4;
  const maxCz = (oz + radius) >> 4;
  for (let cx = minCx; cx <= maxCx; cx += 1) {
    for (let cz = minCz; cz <= maxCz; cz += 1) {
      const col = resolveSwappedPrismarine118Column(bot, cx, cz, columnCache);
      if (col === null) continue;
      if (!Array.isArray(col.sections) || !Array.isArray(col.blockLightSections)) return false;
      const minY = col.minY as number;
      const minSy = Math.max(0, (oy - radius - minY) >> 4);
      const maxSy = Math.min(col.sections.length - 1, (oy + radius - minY) >> 4);
      for (let sy = minSy; sy <= maxSy; sy += 1) {
        if (col.blockLightSections[sy + 1] != null) return false;
        const section = recordOf(col.sections[sy]);
        if (section === null) continue;
        const dataRec = recordOf(section.data);
        const palette = Array.isArray(section.palette)
          ? section.palette
          : Array.isArray(dataRec?.palette)
            ? dataRec.palette
            : null;
        if (palette !== null) {
          for (const sid of palette) {
            if (typeof sid !== "number") return false;
            const name = nonEmptyStringOrNull(blocksByStateId[sid]?.name);
            if (mayEmitBlockLight(name)) return false;
          }
        } else if (dataRec !== null && typeof dataRec.value === "number") {
          const name = nonEmptyStringOrNull(blocksByStateId[dataRec.value]?.name);
          if (mayEmitBlockLight(name)) return false;
        } else {
          // DirectPaletteContainer or unknown section storage: cannot prove dark.
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Propagates local Overworld block and sky light into `(ox, oy, oz)` from nearby
 * live blocks and loaded chunk light arrays. Compensates for Minecraft 1.20.1
 * `block_change` updates (placed light sources or newly excavated air cells)
 * where Mineflayer / `prismarine-chunk` retain stale `0` light until chunk reload.
 */
function propagateOverworldLocalLight(
  bot: MinecraftSnapshotBotView,
  ox: number,
  oy: number,
  oz: number,
  feetBlock: unknown,
  feetBlockName: string,
  initialBlockLight: number | null,
  initialSkyLight: number | null,
  columnCache: Map<string, Prismarine118LightColumn | null>,
  blockCache?: SnapshotBlockCache
): { readonly blockLight: number | null; readonly skyLight: number | null } {
  let blockLight = initialBlockLight;
  let skyLight = initialSkyLight;
  if (
    !isLightTransparentBlock(feetBlockName, () => readBlockPropsSafe(feetBlock)) ||
    typeof bot.blockAt !== "function"
  ) {
    return { blockLight, skyLight };
  }
  const rawRegistry = recordOf(bot.registry);
  const blocksByStateId =
    recordOf(rawRegistry?.blocksByStateId) as Record<number, { readonly name?: unknown }> | null;

  const readRawCell = (x: number, y: number, z: number): unknown => {
    if (blockCache !== undefined) return blockCache.readRaw(x, y, z);
    try {
      return bot.blockAt!(new Vec3(x, y, z), false);
    } catch {
      return null;
    }
  };

  const readCellBlock = (
    x: number,
    y: number,
    z: number
  ): { readonly name: string; readonly raw: unknown } | null => {
    const col = resolveSwappedPrismarine118Column(bot, x >> 4, z >> 4, columnCache);
    if (col !== null && typeof col.getBlockStateId === "function" && blocksByStateId !== null) {
      if (Array.isArray(col.sections)) {
        const sy = (y - (col.minY as number)) >> 4;
        if (sy < 0 || sy >= col.sections.length) return null;
      }
      try {
        const sid = col.getBlockStateId(new Vec3(x & 15, y, z & 15));
        if (typeof sid === "number") {
          const name = nonEmptyStringOrNull(blocksByStateId[sid]?.name);
          if (name !== null) {
            return {
              name,
              raw: isStateDependentLightBlock(name) ? readRawCell(x, y, z) : null,
            };
          }
        }
      } catch {
        // Fall back to bot.blockAt below.
      }
    }
    const raw = readRawCell(x, y, z);
    const name = blockNameOf(raw);
    return name === null ? null : { name, raw };
  };

  const readCellStoredLight = (
    x: number,
    y: number,
    z: number,
    raw: unknown
  ): { readonly blockLight: number | null; readonly skyLight: number | null } => {
    const unswapped = readPrismarine118Light(bot, x, y, z, columnCache);
    if (unswapped !== null) return unswapped;
    const rawRec = recordOf(raw);
    if (rawRec === null) return { blockLight: null, skyLight: null };
    return {
      blockLight: finiteLightOrNull(rawRec.light),
      skyLight: finiteLightOrNull(rawRec.skyLight),
    };
  };

  // Step 1: Trace straight up for direct vertical skylight (15 drops by 0 through air;
  // once filtered by water/ice/leaves/cobweb, each step below the filter attenuates by 1).
  if (skyLight !== null && skyLight < 15) {
    const feetSkyFilter = verticalSkyFilterPenalty(feetBlockName);
    let highestFilterDy = 0;
    for (let dy = 1; dy <= MAX_SKY_COLUMN_TRACE; dy += 1) {
      const cy = oy + dy;
      const cell = readCellBlock(ox, cy, oz);
      if (
        cell === null ||
        !isLightTransparentBlock(cell.name, () => readBlockPropsSafe(cell.raw))
      ) {
        break;
      }
      const cellSky = readCellStoredLight(ox, cy, oz, cell.raw).skyLight;
      if (cellSky === 15) {
        const directSky =
          highestFilterDy === 0
            ? 15 - feetSkyFilter
            : Math.max(0, 15 - (highestFilterDy + 1));
        skyLight = Math.max(skyLight, directSky);
        break;
      }
      if (cellSky !== null && cellSky > 0) {
        skyLight = Math.max(skyLight, Math.max(0, cellSky - dy));
      }
      if (verticalSkyFilterPenalty(cell.name) > 0) {
        highestFilterDy = dy;
        if (15 - (highestFilterDy + 1) <= skyLight) break;
      }
    }
  }

  // Step 2: Bounded backward BFS for nearby live emitters and already-lit neighbor cells.
  let maxBlockDist = blockLight !== null ? Math.max(0, 14 - blockLight) : 0;
  let maxSkyDist = skyLight !== null ? Math.max(0, 14 - skyLight) : 0;
  let maxDepth = Math.max(maxBlockDist, maxSkyDist);
  if (maxDepth === 0) return { blockLight, skyLight };
  if (
    maxSkyDist === 0 &&
    canPruneLocalBlockLightBfs(bot, ox, oy, oz, maxBlockDist, columnCache, blocksByStateId)
  ) {
    return { blockLight, skyLight };
  }

  const visited = new Uint8Array(
    LOCAL_LIGHT_GRID_SPAN * LOCAL_LIGHT_GRID_SPAN * LOCAL_LIGHT_GRID_SPAN
  );
  const queue = new Int32Array(MAX_LOCAL_LIGHT_BFS_CELLS * 4);
  const centerIdx =
    MAX_LOCAL_LIGHT_RADIUS +
    MAX_LOCAL_LIGHT_RADIUS * LOCAL_LIGHT_GRID_SPAN +
    MAX_LOCAL_LIGHT_RADIUS * LOCAL_LIGHT_GRID_SPAN * LOCAL_LIGHT_GRID_SPAN;
  visited[centerIdx] = 1;
  let qHead = 0;
  let qTail = 4; // queue[0..3] = (0, 0, 0, 0)
  let visitedCount = 1;

  while (qHead < qTail) {
    const dx = queue[qHead]!;
    const dy = queue[qHead + 1]!;
    const dz = queue[qHead + 2]!;
    const dist = queue[qHead + 3]!;
    qHead += 4;
    if (dist >= maxDepth) continue;
    const nd = dist + 1;

    for (const [sx, sy, sz] of LOCAL_LIGHT_DIRS) {
      const ndx = dx + sx;
      const ndy = dy + sy;
      const ndz = dz + sz;
      if (
        Math.abs(ndx) > MAX_LOCAL_LIGHT_RADIUS ||
        Math.abs(ndy) > MAX_LOCAL_LIGHT_RADIUS ||
        Math.abs(ndz) > MAX_LOCAL_LIGHT_RADIUS
      ) {
        continue;
      }
      const vIdx =
        ndx +
        MAX_LOCAL_LIGHT_RADIUS +
        (ndz + MAX_LOCAL_LIGHT_RADIUS) * LOCAL_LIGHT_GRID_SPAN +
        (ndy + MAX_LOCAL_LIGHT_RADIUS) * LOCAL_LIGHT_GRID_SPAN * LOCAL_LIGHT_GRID_SPAN;
      if (visited[vIdx] !== 0) continue;
      visited[vIdx] = 1;
      visitedCount += 1;

      const nx = ox + ndx;
      const ny = oy + ndy;
      const nz = oz + ndz;
      const cell = readCellBlock(nx, ny, nz);
      if (cell === null) continue;

      if (blockLight !== null && nd <= maxBlockDist) {
        const emit = blockLightEmission(cell.name, cell.raw);
        if (emit > nd && emit - nd > blockLight) {
          blockLight = emit - nd;
          maxBlockDist = Math.max(0, 14 - blockLight);
          maxDepth = Math.max(maxBlockDist, maxSkyDist);
        }
      }

      if (!isLightTransparentBlock(cell.name, () => readBlockPropsSafe(cell.raw))) {
        continue;
      }

      const stored = readCellStoredLight(nx, ny, nz, cell.raw);
      if (blockLight !== null && stored.blockLight !== null && stored.blockLight - nd > blockLight) {
        blockLight = stored.blockLight - nd;
        maxBlockDist = Math.max(0, 14 - blockLight);
      }
      if (skyLight !== null && stored.skyLight !== null && stored.skyLight - nd > skyLight) {
        skyLight = stored.skyLight - nd;
        maxSkyDist = Math.max(0, 14 - skyLight);
      }
      maxDepth = Math.max(maxBlockDist, maxSkyDist);

      if (nd < maxDepth && visitedCount < MAX_LOCAL_LIGHT_BFS_CELLS && qTail + 4 <= queue.length) {
        queue[qTail] = ndx;
        queue[qTail + 1] = ndy;
        queue[qTail + 2] = ndz;
        queue[qTail + 3] = nd;
        qTail += 4;
      }
    }
  }

  return { blockLight, skyLight };
}

/**
 * Formats an Overworld-only local light fact for `self.status_summary`.
 * Nether and End omit `light=` because they have no sky light and different
 * ambient/spawn rules (avoiding false `light=0/15` darkness readings in Nether).
 * Never fabricates light when the feet block is unloaded or unreadable.
 */
function formatOverworldFeetLight(
  bot: MinecraftSnapshotBotView,
  dimension: string,
  worldDaylight: ObservedWorldDaylight,
  x: number,
  y: number,
  z: number,
  feetBlock: unknown,
  feetBlockName: string | null,
  blockCache?: SnapshotBlockCache
): string | null {
  if (dimension !== "overworld" || feetBlockName === null || !isRecord(feetBlock)) {
    return null;
  }
  const columnCache = new Map<string, Prismarine118LightColumn | null>();
  const unswapped = readPrismarine118Light(bot, x, y, z, columnCache);
  let blockLight =
    unswapped !== null ? unswapped.blockLight : finiteLightOrNull(feetBlock.light);
  let skyLight =
    unswapped !== null ? unswapped.skyLight : finiteLightOrNull(feetBlock.skyLight);
  if (blockLight === null && skyLight === null) return null;

  const selfEmission = blockLightEmission(feetBlockName, feetBlock);
  if (selfEmission > 0 && blockLight !== null) {
    blockLight = Math.max(blockLight, selfEmission);
  }

  const propagated = propagateOverworldLocalLight(
    bot,
    x,
    y,
    z,
    feetBlock,
    feetBlockName,
    blockLight,
    skyLight,
    columnCache,
    blockCache
  );
  blockLight = propagated.blockLight;
  skyLight = propagated.skyLight;

  const skyInfo = computeOverworldSkyDarken(worldDaylight);
  if (blockLight !== null && skyLight !== null) {
    const effective =
      skyLight === 0
        ? blockLight
        : skyInfo !== null
          ? Math.max(blockLight, Math.max(0, skyLight - skyInfo.darken))
          : null;
    if (effective !== null) {
      const nightTag = skyInfo?.isNight && skyLight > 0 ? ", night" : "";
      return `light=${effective}/15 (block=${blockLight}, sky=${skyLight}${nightTag})`;
    }
  }
  return `light=(block=${blockLight ?? "?"}, sky_exposure=${skyLight ?? "?"})`;
}

/**
 * Reads and formats the Overworld local light fact at a given integer block
 * cell. Returns `null` outside the Overworld or when the block/light reading is
 * unavailable.
 */
export function readOverworldFeetLightSummary(
  bot: MinecraftSnapshotBotView,
  dimension: string,
  position: { readonly x: number; readonly y: number; readonly z: number }
): string | null {
  if (dimension !== "overworld" || typeof bot.blockAt !== "function") {
    return null;
  }
  let feetBlock: unknown;
  try {
    feetBlock = bot.blockAt(new Vec3(position.x, position.y, position.z));
  } catch {
    return null;
  }
  const feetBlockName = blockNameOf(feetBlock);
  return formatOverworldFeetLight(
    bot,
    dimension,
    readObservedWorldDaylight(bot),
    position.x,
    position.y,
    position.z,
    feetBlock,
    feetBlockName
  );
}

function trackedEntityOf(entities: unknown, id: number): Record<string, unknown> | null {
  if (!isRecord(entities)) return null;
  const indexed = recordOf(entities[id]);
  if (indexed !== null && indexed.isValid !== false) return indexed;
  return Object.values(entities).find((entry): entry is Record<string, unknown> =>
    isRecord(entry) && entry.id === id && entry.isValid !== false
  ) ?? null;
}

function leashHolderLabel(holderEntityId: number, selfEntityId: number | null, botEntities: unknown): string {
  return formatLeashHolderTarget(holderEntityId, selfEntityId, (id) => {
    const found = trackedEntityOf(botEntities, id);
    return typeof found?.name === "string" ? { name: found.name } : null;
  });
}

// Java 1.20.1 player inventory slots 5–8, with [defense, toughness] per item.
const ARMOR_SLOTS = [
  ["head", new Map([
    ["leather_helmet", [1, 0]], ["golden_helmet", [2, 0]], ["chainmail_helmet", [2, 0]],
    ["iron_helmet", [2, 0]], ["turtle_helmet", [2, 0]], ["diamond_helmet", [3, 2]], ["netherite_helmet", [3, 3]],
  ])],
  ["torso", new Map([
    ["leather_chestplate", [3, 0]], ["golden_chestplate", [5, 0]], ["chainmail_chestplate", [5, 0]],
    ["iron_chestplate", [6, 0]], ["diamond_chestplate", [8, 2]], ["netherite_chestplate", [8, 3]],
  ])],
  ["legs", new Map([
    ["leather_leggings", [2, 0]], ["golden_leggings", [3, 0]], ["chainmail_leggings", [4, 0]],
    ["iron_leggings", [5, 0]], ["diamond_leggings", [6, 2]], ["netherite_leggings", [6, 3]],
  ])],
  ["feet", new Map([
    ["leather_boots", [1, 0]], ["golden_boots", [1, 0]], ["chainmail_boots", [1, 0]],
    ["iron_boots", [2, 0]], ["diamond_boots", [3, 2]], ["netherite_boots", [3, 3]],
  ])],
] as const;

const NOTABLE_OBSERVATION_BUDGET = 20;
const NEARBY_SUMMARY_BUDGET = 8;
const MAX_TORCH_LOS_CHECKS = 32;

const PLACED_TORCH_BLOCKS: ReadonlySet<string> = new Set([
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
]);

const NOTABLE_EXACT_BLOCKS: ReadonlySet<string> = new Set([
  ...STATION_BLOCKS,
  "respawn_anchor",
  "lava",
  "water",
  "grass",
  "short_grass",
  "tall_grass",
  "fern",
  "large_fern",
  "farmland",
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "sugar_cane",
  "pumpkin",
  "melon",
  "hay_block",
  "nether_wart",
  "sweet_berry_bush",
  "cave_vines",
  "cave_vines_plant",
  "bamboo",
  "cactus",
  "brown_mushroom",
  "red_mushroom",
  "warped_fungus",
  "crimson_fungus",
  "ancient_debris",
  "obsidian",
  "crying_obsidian",
  "glowstone",
  "rail",
  "powered_rail",
  "detector_rail",
  "activator_rail",
  "cobweb",
  "bookshelf",
  "chiseled_bookshelf",
  "bee_nest",
  "beehive",
  "tnt",
  "powder_snow",
  "amethyst_cluster",
  "budding_amethyst",
  "pointed_dripstone",
  "sponge",
  "wet_sponge",
  "slime_block",
  "honey_block",
  "dried_kelp_block",
  "coal_block",
  "iron_block",
  "copper_block",
  "gold_block",
  "redstone_block",
  "lapis_block",
  "diamond_block",
  "emerald_block",
  "netherite_block",
  "raw_iron_block",
  "raw_copper_block",
  "raw_gold_block",
  "chain",
  "lantern",
  "mossy_cobblestone",
  "spawner",
]);

function isNotableSnapshotBlock(name: string): boolean {
  return (
    NOTABLE_EXACT_BLOCKS.has(name) ||
    isContainerAnchorBlock(name) ||
    name.endsWith("_log") ||
    name.endsWith("_stem") ||
    name.endsWith("_ore") ||
    name.endsWith("_bed") ||
    name.endsWith("_fence_gate") ||
    name.endsWith("_door")
  );
}

interface ObservedBiome {
  readonly name: string;
  readonly method: "bot.blockAt.biome" | "bot.world.getBiome";
}

function normalizeBiomeName(raw: unknown): string | null {
  const text = nonEmptyStringOrNull(raw)?.trim() ?? null;
  if (text === null || text.length === 0) return null;
  const bare = (text.startsWith("minecraft:") ? text.slice("minecraft:".length) : text).trim();
  if (bare.length === 0 || bare.toLowerCase() === "unknown") return null;
  return bare;
}

function resolveBiomeFromRegistry(bot: MinecraftSnapshotBotView, id: number): string | null {
  if (!Number.isInteger(id) || id < 0) return null;
  const rawBiomes = recordOf(bot.registry)?.biomes;
  const entry = Array.isArray(rawBiomes)
    ? recordOf(rawBiomes[id])
    : (() => {
        const biomes = recordOf(rawBiomes);
        return biomes === null ? null : recordOf(biomes[id] ?? biomes[String(id)]);
      })();
  return normalizeBiomeName(entry?.name);
}

function readBiomeFromValue(bot: MinecraftSnapshotBotView, raw: unknown): string | null {
  if (typeof raw === "number") return resolveBiomeFromRegistry(bot, raw);
  if (typeof raw === "string") return normalizeBiomeName(raw);
  const record = recordOf(raw);
  if (record === null) return null;
  const direct = normalizeBiomeName(record.name);
  if (direct !== null) return direct;
  if (typeof record.id === "number") return resolveBiomeFromRegistry(bot, record.id);
  return null;
}

function readObservedBiome(
  bot: MinecraftSnapshotBotView,
  feetBlock: unknown,
  position: MinecraftVec3 | null,
): ObservedBiome | null {
  const fromBlock = readBiomeFromValue(bot, recordOf(feetBlock)?.biome);
  if (fromBlock !== null) return { name: fromBlock, method: "bot.blockAt.biome" };
  const world = recordOf(bot.world);
  if (position === null || world === null || typeof world.getBiome !== "function") return null;
  try {
    const raw = (world.getBiome as (pos: Vec3) => unknown)(
      new Vec3(Math.floor(position.x), Math.floor(position.y + 0.15), Math.floor(position.z)),
    );
    if (isRecord(raw) && typeof raw.then === "function") return null;
    const fromWorld = readBiomeFromValue(bot, raw);
    return fromWorld === null ? null : { name: fromWorld, method: "bot.world.getBiome" };
  } catch {
    return null;
  }
}

function selfStatusSummaryObservation(
  bot: MinecraftSnapshotBotView,
  entity: Record<string, unknown> | null,
  position: MinecraftVec3 | null,
  observedAt: number,
  { selfEntityId, leashHolders, deflecting, personalRespawn, lastDeath }: Pick<CaptureMinecraftSnapshotInput, "selfEntityId" | "leashHolders" | "deflecting" | "personalRespawn" | "lastDeath">,
  targetBlock?: MinecraftObservation,
  includeNotableBlocks = true,
  observedNotables?: ObservedNotableBlock[],
  blockCache?: SnapshotBlockCache,
  dimension = "unknown",
  observedBiomeName?: string | null,
  ridingLabel: string | null = null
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
  if (healthVal !== null) parts.push(`health=${healthVal}/20`);
  if (deflecting === true) parts.push("deflecting=true");
  if (foodVal !== null) {
    const satPart = satVal !== null ? `, sat=${satVal.toFixed(1)}` : "";
    const foodInt = Math.trunc(foodVal);
    const regenCapNote =
      bot.isAlive !== false &&
      healthVal !== null &&
      healthVal > 0 &&
      healthVal < 20 &&
      foodInt >= 18
        ? foodInt >= 20
          ? satVal !== null && satVal > 0
            ? " (regen_fast; full)"
            : " (regen_active; full)"
          : ` (regen_active; +${20 - foodInt} to cap)`
        : "";
    parts.push(`food=${foodVal}/20${satPart}${regenCapNote}`);
  }
  const worldDaylight = readObservedWorldDaylight(bot);
  parts.push(...formatWorldDaylightSummary(worldDaylight, dimension));
  const xpLevel = readOwnXpLevel(bot);
  if (xpLevel !== null) parts.push(`xp_lvl=${xpLevel}`);
  const slots = recordOf(bot.inventory)?.slots;
  const foodsByName = recordOf(recordOf(bot.registry)?.foodsByName);
  if (Array.isArray(slots) && foodsByName !== null) {
    const sampleCount = Math.min(slots.length, MAX_INVENTORY_SLOTS);
    const carriedEdible: MinecraftCarriedEdibleItem[] = [];
    let redMushroomCount = 0;
    let brownMushroomCount = 0;
    let bowlCount = 0;
    let unreadableFoodSlot = false;
    for (let index = 9; index < sampleCount; index += 1) {
      const rawSlot = slots[index];
      if (rawSlot === null || rawSlot === undefined) continue;
      if (!isRecord(rawSlot)) {
        unreadableFoodSlot = true;
        break;
      }
      const itemName = nonEmptyStringOrNull(rawSlot.name);
      const itemCount = finiteNumberOrNull(rawSlot.count);
      if (itemName === null || itemCount === null) {
        unreadableFoodSlot = true;
        break;
      }
      if (itemName === "red_mushroom") redMushroomCount += itemCount;
      else if (itemName === "brown_mushroom") brownMushroomCount += itemCount;
      else if (itemName === "bowl") bowlCount += itemCount;
      if (Object.hasOwn(foodsByName, itemName)) {
        carriedEdible.push(buildCarriedEdibleEntry(index, itemName, itemCount, foodsByName));
      }
    }
    if (!unreadableFoodSlot) {
      const baseFood = summarizeCarriedEdibleItems(carriedEdible).summaryFragment;
      const craftableStew = formatCraftableMushroomStewFragment(
        { redMushroomCount, brownMushroomCount, bowlCount },
        foodsByName,
      );
      parts.push(craftableStew === undefined ? baseFood : `${baseFood} ${craftableStew}`);
    }
  }
  const armor: string[] = [];
  const equippedSlotDetails: string[] = [];
  const emptyArmorSlots: Array<{
    readonly slot: (typeof ARMOR_SLOTS)[number][0];
    readonly items: (typeof ARMOR_SLOTS)[number][1];
  }> = [];
  let slotDefense = 0;
  let slotToughness = 0;
  if (Array.isArray(slots)) {
    ARMOR_SLOTS.forEach(([slot, items], index) => {
      const name = nonEmptyStringOrNull(recordOf(slots[5 + index])?.name);
      if (name === null) {
        emptyArmorSlots.push({ slot, items });
        equippedSlotDetails.push(`${slot}:empty`);
        return;
      }
      armor.push(`${slot}:${name}`);
      equippedSlotDetails.push(`${slot}:${name}`);
      const [defense, toughness] = items.get(name) ?? [0, 0];
      slotDefense += defense;
      slotToughness += toughness;
    });
  }
  const points = effectiveEntityAttribute(entity, "armor", 0, 30) ?? slotDefense;
  const toughness = effectiveEntityAttribute(entity, "armor_toughness", 0, 20) ?? slotToughness;
  if (armor.length > 0 || points > 0 || toughness > 0) {
    const equipped = armor.length > 0 ? ` [${equippedSlotDetails.join(",")}]` : "";
    parts.push(`armor=${Number(points.toFixed(2))}/20 (toughness=${Number(toughness.toFixed(2))})${equipped}`);
  }
  if (Array.isArray(slots) && emptyArmorSlots.length > 0) {
    const sampleCount = Math.min(slots.length, MAX_INVENTORY_SLOTS);
    const carriedForEmpty: string[] = [];
    for (const { slot, items } of emptyArmorSlots) {
      let best:
        | {
            readonly name: string;
            readonly defense: number;
            readonly remainingDurability: number;
            readonly maxDurability: number | null;
            readonly slotIndex: number;
          }
        | null = null;
      for (let index = 9; index < sampleCount; index += 1) {
        const raw = recordOf(slots[index]);
        if (raw === null) continue;
        const name = nonEmptyStringOrNull(raw.name);
        if (name === null) continue;
        const stats = items.get(name);
        if (stats === undefined) continue;
        const maxDurability = finiteNumberOrNull(raw.maxDurability);
        const durabilityUsed = finiteNumberOrNull(raw.durabilityUsed);
        const remainingDurability =
          maxDurability !== null && maxDurability > 0
            ? Math.max(0, Math.trunc(maxDurability - (durabilityUsed ?? 0)))
            : -1;
        const defense = stats[0];
        if (
          best === null ||
          defense > best.defense ||
          (defense === best.defense && remainingDurability > best.remainingDurability)
        ) {
          best = {
            name,
            defense,
            remainingDurability,
            maxDurability: maxDurability !== null && maxDurability > 0 ? Math.trunc(maxDurability) : null,
            slotIndex: index,
          };
        }
      }
      if (best !== null) {
        const durTag =
          best.maxDurability !== null && best.remainingDurability >= 0
            ? `(${best.remainingDurability}/${best.maxDurability})`
            : "";
        carriedForEmpty.push(`${slot}:${best.name}${durTag}@s${best.slotIndex}`);
      }
    }
    if (carriedForEmpty.length > 0) {
      parts.push(`carried_unequipped_armor=[${carriedForEmpty.join(",")}]`);
    }
  }
  if (position !== null) {
    let carriedBed = false;
    let carriedRespawnAnchor = false;
    if (Array.isArray(slots)) {
      const sampleCount = Math.min(slots.length, MAX_INVENTORY_SLOTS);
      for (let index = 9; index < sampleCount; index += 1) {
        const itemName = nonEmptyStringOrNull(recordOf(slots[index])?.name);
        if (itemName === null) continue;
        if (itemName.endsWith("_bed")) carriedBed = true;
        else if (itemName === "respawn_anchor") carriedRespawnAnchor = true;
      }
    }
    let respawnDist: number | null = null;
    const confirmedSameDim = personalRespawn != null && personalRespawn.dimension === dimension
      ? personalRespawn.position
      : null;
    if (confirmedSameDim !== null) {
      respawnDist = Math.hypot(
        position.x - (confirmedSameDim.x + 0.5),
        position.y - confirmedSameDim.y,
        position.z - (confirmedSameDim.z + 0.5),
      );
      if (respawnDist >= RESPAWN_DISTANCE_MIN_M) {
        parts.push(`respawn=(${confirmedSameDim.x},${confirmedSameDim.y},${confirmedSameDim.z}) ~${Math.round(respawnDist)}m away`);
      }
    } else if (dimension === "overworld") {
      const worldSpawn = vec3OrNull(bot.spawnPoint);
      if (worldSpawn !== null) {
        respawnDist = Math.hypot(
          position.x - worldSpawn.x,
          position.y - worldSpawn.y,
          position.z - worldSpawn.z,
        );
        if (respawnDist >= RESPAWN_DISTANCE_MIN_M) {
          parts.push(
            `world_spawn=(${Math.round(worldSpawn.x)},${Math.round(worldSpawn.y)},${Math.round(worldSpawn.z)}) ~${Math.round(respawnDist)}m away (personal respawn unconfirmed)`
          );
        }
      }
    }
    if (dimension === "overworld" && (carriedBed || (respawnDist !== null && respawnDist >= BED_CARRIED_DISTANCE_MIN_M))) {
      parts.push(`bed_carried=${carriedBed ? "yes" : "no"}`);
    } else if (dimension === "the_nether" && carriedRespawnAnchor) {
      parts.push("respawn_anchor_carried=yes");
    }
  }
  if (lastDeath != null) {
    const deathAgeMs = observedAt - lastDeath.diedAt;
    if (Number.isFinite(deathAgeMs) && deathAgeMs >= 0 && deathAgeMs <= LAST_DEATH_TTL_MS) {
      const coords = `(${lastDeath.position.x},${lastDeath.position.y},${lastDeath.position.z})`;
      let locationTag = "";
      if (lastDeath.dimension === dimension && position !== null) {
        const deathCenter = {
          x: lastDeath.position.x + 0.5,
          y: lastDeath.position.y,
          z: lastDeath.position.z + 0.5,
        };
        const dist = Math.round(
          Math.hypot(
            deathCenter.x - position.x,
            deathCenter.y - position.y,
            deathCenter.z - position.z
          )
        );
        const bearing = relativeBearingTag(position, deathCenter);
        locationTag = ` ~${dist}m${bearing.length > 0 ? ` (${bearing})` : ""}`;
      } else if (lastDeath.dimension !== "unknown" && lastDeath.dimension !== dimension) {
        locationTag = ` in ${lastDeath.dimension}`;
      }
      let invSuffix = "";
      if (lastDeath.inventoryState === "retained") {
        invSuffix = " (inventory kept on death; no items lost)";
      } else if (lastDeath.inventoryState === "dropped") {
        const currentItems = readCarriedInventoryCounts(bot);
        if (lastDeath.preDeathItems !== undefined && currentItems !== null) {
          const missing = diffMissingInventory(lastDeath.preDeathItems, currentItems);
          const formatted = formatInventorySummaryList(missing);
          invSuffix =
            formatted !== undefined
              ? ` [missing_since_death: ${formatted}]`
              : " (pre-death items back in inventory)";
        } else if (lastDeath.preDeathInventory !== undefined) {
          invSuffix = ` [missing_since_death: ${lastDeath.preDeathInventory}]`;
        }
      } else if (
        lastDeath.inventoryState === undefined &&
        lastDeath.preDeathInventory !== undefined
      ) {
        invSuffix = ` [pre_death_inventory: ${lastDeath.preDeathInventory}]`;
      }
      parts.push(`last_death=${coords}${locationTag} ${Math.floor(deathAgeMs / 1_000)}s ago${invSuffix}`);
    }
  }
  if (selfEntityId !== null && leashHolders !== undefined) {
    const heldIds = [...leashHolders]
      .filter(([id, holderId]) => holderId === selfEntityId && Number.isInteger(id) && id > 0)
      .map(([id]) => id)
      .sort((left, right) => left - right);
    if (heldIds.length > 0) {
      const entries = heldIds.slice(0, 6).map((id) => {
        const target = trackedEntityOf(bot.entities, id);
        const label = nonEmptyStringOrNull(target?.name) ?? nonEmptyStringOrNull(target?.type) ?? "entity";
        const targetPosition = vec3OrNull(target?.position);
        if (targetPosition === null) return `${label}#${id}`;
        const { x, y, z } = targetPosition;
        const coords = `${label}#${id}@(${Math.round(x)},${Math.round(y)},${Math.round(z)})`;
        if (position === null) return coords;
        const distance = Math.hypot(x - position.x, y - position.y, z - position.z);
        return `${coords} ${distance.toFixed(1)}m`;
      });
      if (heldIds.length > entries.length) entries.push(`+${heldIds.length - entries.length} more`);
      parts.push(`leashed=[${entries.join(", ")}]`);
    }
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
      return observedBlockLabel(name, raw);
    } catch {
      return name;
    }
  };
  let feetBlock: unknown = null;
  let feetBlockName: string | null = null;
  let feetBlockLabel: string | null = null;
  if (position !== null && typeof bot.blockAt === "function") {
    try {
      const fbx = Math.floor(position.x);
      const fby = Math.floor(position.y + 0.15);
      const fbz = Math.floor(position.z);
      feetBlock =
        blockCache !== undefined
          ? blockCache.readRaw(fbx, fby, fbz)
          : bot.blockAt(new Vec3(fbx, fby, fbz));
      feetBlockName = blockNameOf(feetBlock);
      if (feetBlockName !== null) {
        feetBlockLabel = hasStateLabelAnnotation(feetBlockName)
          ? observedBlockLabel(feetBlockName, feetBlock)
          : feetBlockName;
      }
    } catch {
      feetBlock = null;
      feetBlockName = null;
      feetBlockLabel = null;
    }
  }
  const biomeName =
    observedBiomeName !== undefined
      ? observedBiomeName
      : (readObservedBiome(bot, feetBlock, position)?.name ?? null);
  const canReadFeetBlock = position !== null && typeof bot.blockAt === "function";
  // Mineflayer leaves entity.isInWater / entity.isInLava / entity.onGround frozen
  // at the pre-mount state while riding, so rely on the live block at the vehicle pose.
  const inWaterObserved =
    ridingLabel !== null && canReadFeetBlock
      ? feetBlockName === "water"
      : inWater === true || feetBlockName === "water";
  const inLavaObserved =
    ridingLabel !== null && canReadFeetBlock
      ? feetBlockName === "lava"
      : inLava === true || feetBlockName === "lava";
  if (position !== null) {
    const x = Math.floor(position.x);
    const y = Math.floor(position.y + 0.15);
    const z = Math.floor(position.z);
    parts.push(`cell=(${x},${y},${z})`);
    if (biomeName !== null) parts.push(`biome=${biomeName}`);
    const feetLightSummary = formatOverworldFeetLight(
      bot,
      dimension,
      worldDaylight,
      x,
      y,
      z,
      feetBlock,
      feetBlockName,
      blockCache
    );
    if (feetLightSummary !== null) {
      parts.push(feetLightSummary);
      if (dimension === "overworld" && feetLightSummary.includes("sky=0")) {
        parts.push("no_sky_access");
      }
    }
    // Strict overlap matches placeCell: touching a block face occupies no volume.
    const footprint = (center: number, cell: number) => {
      if (center - 0.3 < cell) return [cell - 1, cell];
      if (center + 0.3 > cell + 1) return [cell, cell + 1];
      return [cell];
    };
    const xs = footprint(position.x, x);
    const zs = footprint(position.z, z);
    if (xs.length > 1 || zs.length > 1) {
      const cells = xs.flatMap(bx => zs.map(bz => `(${bx},${y},${bz})`));
      parts.push(`body_cells=[${cells.join(",")}]`);
    }
  }
  const selfYawVal = finiteNumberOrNull(entity?.yaw);
  if (selfYawVal !== null) {
    parts.push(`facing=${formatYawFacing(selfYawVal)}`);
  }
  if (ridingLabel !== null) {
    parts.push(`riding=${ridingLabel}`);
  }
  if (inLavaObserved) {
    parts.push("in_lava");
  }
  if (inWaterObserved) {
    parts.push(oxygen !== null ? `in_water (oxygen ${oxygen}/20)` : "in_water");
  } else if (oxygen !== null) {
    parts.push(`oxygen=${oxygen}/20`);
  }
  if (ridingLabel === null) {
    if (onGround === true) {
      parts.push("on_ground");
    } else if (onGround === false) {
      parts.push(inWaterObserved || inLavaObserved ? "not_grounded" : "airborne");
    }
  }
  if (feetBlockName !== null && feetBlockName !== "air" && feetBlockName !== "cave_air" && feetBlockName !== "void_air") {
    parts.push(`feet_block=${feetBlockLabel ?? feetBlockName}`);
  }
  if (position !== null && typeof bot.blockAt === "function") {
    const bx = Math.floor(position.x);
    const by = Math.floor(position.y + 0.15);
    const bz = Math.floor(position.z);
    const { readName, readRaw } = blockCache ?? createSnapshotBlockCache(bot, bx, by, bz);
    const readProperties = (x: number, y: number, z: number) => readBlockPropsSafe(readRaw(x, y, z));
    const isAirLike = (name: string | null): boolean =>
      name === "air" || name === "cave_air" || name === "void_air";
    const isPortalBlock = (name: string | null): boolean =>
      name === "nether_portal" || name === "end_portal" || name === "end_gateway";
    // The first two cells are already known to be air. Stop at the first
    // obstruction or gap in the loaded column.
    const readDeepDrop = (x: number, z: number): string => {
      for (let depth = 3; depth <= 17; depth += 1) {
        const name = readName(x, by - depth, z);
        if (name === null) return `drop>=${depth - 1}(unknown)`;
        if (!isAirLike(name)) return `drop=${depth - 1}->${name}`;
      }
      return "drop>16(open)";
    };
    const isSolidLike = (name: string | null): boolean =>
      name !== null && !isAirLike(name) && !isPortalBlock(name) && name !== "water" && name !== "lava";
    const isWalkablePassageFloor = (name: string | null): boolean =>
      isSolidLike(name) &&
      name !== "flowing_water" &&
      name !== "flowing_lava" &&
      name !== "fire" &&
      name !== "soul_fire";
    const isPassablePassageCell = (name: string | null): boolean =>
      isAirLike(name) ||
      name === "torch" ||
      name === "wall_torch" ||
      name === "soul_torch" ||
      name === "soul_wall_torch" ||
      name === "redstone_torch" ||
      name === "redstone_wall_torch";
    const MAX_OPEN_PASSAGE_PROBE = 6;
    const isClimbableStepBlock = (name: string | null): boolean =>
      name !== null &&
      isSolidLike(name) &&
      !isTallBarrierBlock(name) &&
      name !== "fire" &&
      name !== "soul_fire" &&
      name !== "flowing_lava" &&
      (isOpaqueOcclusionBlock(name) ||
        name === "glass" ||
        name.endsWith("_glass") ||
        name.endsWith("_leaves"));
    const horizDirs: ReadonlyArray<readonly [string, number, number]> = [
      ["N", 0, -1],
      ["E", 1, 0],
      ["S", 0, 1],
      ["W", -1, 0],
    ];
    const neighbors = horizDirs.map(([label, dx, dz]) => {
      const x = bx + dx;
      const z = bz + dz;
      const feetName = readName(x, by, z);
      const headName = readName(x, by + 1, z);
      const isDoor = feetName?.endsWith("_door") === true;
      const openDoorOrGate = (isDoor || feetName?.endsWith("_fence_gate") === true) &&
        readOpenBlockState(readProperties(x, by, z)) === true;
      const openUpperDoor = isDoor && openDoorOrGate && headName === feetName &&
        readOpenBlockState(readProperties(x, by + 1, z)) === true;
      const atFloorLevel = isAirLike(feetName) || openDoorOrGate || isPortalBlock(feetName) ||
        feetName?.endsWith("_carpet") === true || feetName?.endsWith("_pressure_plate") === true;
      const bottomSlabStep = feetName?.endsWith("_slab") === true &&
        readProperties(x, by, z)?.type === "bottom" &&
        isAirLike(headName) && isAirLike(readName(x, by + 2, z));
      const countsAsWall = isSolidLike(feetName) && !atFloorLevel && !bottomSlabStep;
      const isStepUp =
        !atFloorLevel &&
        isClimbableStepBlock(feetName) &&
        isAirLike(headName) &&
        isAirLike(readName(x, by + 2, z));
      const upperTread = isStepUp ? readName(x + dx, by + 1, z + dz) : null;
      const isStairUp =
        isStepUp &&
        isClimbableStepBlock(upperTread) &&
        isAirLike(readName(x + dx, by + 2, z + dz)) &&
        isAirLike(readName(x + dx, by + 3, z + dz));
      const stepUpKind: "ascending_stair" | "step_up" | null = isStairUp
        ? "ascending_stair"
        : isStepUp
          ? "step_up"
          : null;
      let passageKind: string | null = null;
      if (isAirLike(feetName) && isPassablePassageCell(headName)) {
        // Zero-x-ray corridor probe: advance strictly through loaded passable cells
        // with walkable floor so confined feet_around distinguishes existing tunnels
        // and descending stairs from 1-block alcoves or solid rock.
        let openSteps = 0;
        for (let step = 1; step <= MAX_OPEN_PASSAGE_PROBE; step += 1) {
          const cx = bx + dx * step;
          const cz = bz + dz * step;
          const stepFeet = step === 1 ? feetName : readName(cx, by, cz);
          const stepHead = step === 1 ? headName : readName(cx, by + 1, cz);
          const stepFloor = readName(cx, by - 1, cz);
          if (
            !isPassablePassageCell(stepFeet) ||
            !isPassablePassageCell(stepHead) ||
            !isWalkablePassageFloor(stepFloor)
          ) {
            break;
          }
          openSteps = step;
        }
        if (openSteps >= 2) {
          passageKind =
            openSteps >= MAX_OPEN_PASSAGE_PROBE
              ? `open_passage(>=${MAX_OPEN_PASSAGE_PROBE}m)`
              : `open_passage(${openSteps}m)`;
        } else if (
          isAirLike(readName(x, by - 1, z)) &&
          isWalkablePassageFloor(readName(x, by - 2, z)) &&
          isPassablePassageCell(readName(x + dx, by, z + dz)) &&
          isPassablePassageCell(readName(x + dx, by - 1, z + dz)) &&
          isAirLike(readName(x + dx, by - 2, z + dz)) &&
          isWalkablePassageFloor(readName(x + dx, by - 3, z + dz))
        ) {
          passageKind = "descending_stair(-1y/step)";
        }
      }
      return {
        label, x, z, feetName, headName, openDoorOrGate, openUpperDoor, atFloorLevel, countsAsWall, stepUpKind, passageKind,
      };
    });
    const formatStepUpLabel = (kind: "ascending_stair" | "step_up", display: string): string =>
      kind === "ascending_stair" ? `ascending_stair(+1y/step,${display})` : `${kind}(${display})`;
    const solidWallCount = neighbors.filter(({ countsAsWall }) => countsAsWall).length;
    if (inWaterObserved || solidWallCount >= 2) {
      const selfHeadName = readName(bx, by + 1, bz);
      if (
        selfHeadName !== null &&
        (inWaterObserved ||
          (selfHeadName !== "air" &&
            selfHeadName !== "cave_air" &&
            selfHeadName !== "void_air"))
      ) {
        parts.push(
          `head_block=${readAnnotatedLabel(selfHeadName, bx, by + 1, bz)}`
        );
      }
      const feetAround = neighbors.flatMap(({ label, x, z, feetName, stepUpKind, passageKind }) => {
        if (feetName === null) return [];
        const display = readAnnotatedLabel(feetName, x, by, z);
        const formatted =
          stepUpKind !== null
            ? formatStepUpLabel(stepUpKind, display)
            : (passageKind ?? display);
        return [`${label}(${x},${by},${z}):${formatted}`];
      });
      if (feetAround.length > 0) {
        parts.push(`feet_around=[${feetAround.join(", ")}]`);
      }
      const headAround: string[] = [];
      for (const { label, headName } of neighbors) {
        if (headName !== null) headAround.push(`${label}:${headName}`);
      }
      const upName = readName(bx, by + 2, bz);
      if (headAround.length > 0) {
        parts.push(`head(y=${by + 1})=[${headAround.join(", ")}]`);
      }
      if (upName !== null) {
        let upAnnotation = "";
        if (isAirLike(upName)) {
          // Bounded overhead probe (y+3..y+6) so an enclosed tunnel/stair ceiling
          // above 1 block of headroom is not mistaken for open sky.
          for (let ceilingY = by + 3; ceilingY <= by + 6; ceilingY += 1) {
            const ceilingName = readName(bx, ceilingY, bz);
            if (ceilingName === null || isAirLike(ceilingName)) continue;
            let solidThickness = 0;
            for (let dy = 0; dy < 4; dy += 1) {
              const layerName = dy === 0 ? ceilingName : readName(bx, ceilingY + dy, bz);
              if (!isSolidLike(layerName)) break;
              solidThickness += 1;
            }
            upAnnotation =
              solidThickness >= 4
                ? `(ceiling=${ceilingName}@y=${ceilingY}, overhead_solid>=4)`
                : `(ceiling=${ceilingName}@y=${ceilingY})`;
            break;
          }
        }
        parts.push(`up(${bx},${by + 2},${bz}):${upName}${upAnnotation}`);
      }
      const downName = readName(bx, by - 1, bz);
      if (downName !== null) {
        parts.push(`down(${bx},${by - 1},${bz}):${readAnnotatedLabel(downName, bx, by - 1, bz)}`);
      }
      const openFloor: string[] = [];
      for (const { label, x, z, atFloorLevel } of neighbors) {
        if (atFloorLevel) {
          const floorName = readName(x, by - 1, z);
          if (floorName !== null) {
            if (isAirLike(floorName)) {
              const belowName = readName(x, by - 2, z);
              const dropTag =
                belowName === null
                  ? "drop=unknown"
                  : isAirLike(belowName)
                    ? readDeepDrop(x, z)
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
    } else {
      const adjacent: string[] = [];
      for (const { label, x, z, feetName, headName, openDoorOrGate, openUpperDoor, atFloorLevel, stepUpKind } of neighbors) {
        if (!atFloorLevel && feetName !== null && isSolidLike(feetName)) {
          const display = readAnnotatedLabel(feetName, x, by, z);
          const formatted = stepUpKind !== null ? formatStepUpLabel(stepUpKind, display) : `wall(${display})`;
          adjacent.push(`${label}(${x},${by},${z}):${formatted}`);
        } else if (atFloorLevel) {
          if (openDoorOrGate && feetName !== null) {
            adjacent.push(`${label}(${x},${by},${z}):open_passage(${readAnnotatedLabel(feetName, x, by, z)})`);
          } else if (isPortalBlock(feetName) && feetName !== null) {
            let portalFloorY = by;
            for (let depth = 1; depth <= 3; depth += 1) {
              if (readName(x, by - depth, z) === feetName) {
                portalFloorY = by - depth;
              } else {
                break;
              }
            }
            const floorSuffix = portalFloorY < by ? `,floor_y=${portalFloorY}` : "";
            adjacent.push(`${label}(${x},${by},${z}):portal(${readAnnotatedLabel(feetName, x, by, z)}${floorSuffix})`);
          }
          if (!openUpperDoor && isSolidLike(headName)) {
            const ceilingTag = isPortalBlock(feetName) ? "portal_frame_top" : "low_ceiling";
            adjacent.push(`${label}(${x},${by + 1},${z}):${ceilingTag}(${headName})`);
          }
          const floorName = readName(x, by - 1, z);
          if (isAirLike(floorName)) {
            const belowName = readName(x, by - 2, z);
            if (belowName === null) {
              adjacent.push(`${label}(${x},${by - 1},${z}):drop=unknown`);
            } else if (isAirLike(belowName)) {
              adjacent.push(`${label}(${x},${by - 1},${z}):${readDeepDrop(x, z)}`);
            }
          } else if (floorName === "lava" || floorName === "water") {
            adjacent.push(`${label}(${x},${by - 1},${z}):${floorName}`);
          }
        }
      }
      if (adjacent.length > 0) {
        parts.push(`adjacent=[${adjacent.join(", ")}]`);
      }
      const upName = readName(bx, by + 2, bz);
      if (isSolidLike(upName)) {
        parts.push(`up(${bx},${by + 2},${bz}):${upName}`);
      }
    }
    // Bounded local scan of already-loaded notable blocks (resources, stations,
    // hazards, structures) within a local box and a 10-block radius. Report
    // only blocks with an exposed face and clear voxel line of sight.
    if (includeNotableBlocks) {
      const eye = {
        x: position.x,
        y: position.y + (finiteNumberOrNull(entity?.eyeHeight) ?? 1.62),
        z: position.z,
      };

      const notableCandidates = new Map<
        string,
        Array<{ readonly x: number; readonly y: number; readonly z: number; readonly distSq: number }>
      >();
      const torchCandidates: Array<{
        readonly x: number;
        readonly y: number;
        readonly z: number;
        readonly distSq: number;
      }> = [];
      if (feetBlockName !== null && PLACED_TORCH_BLOCKS.has(feetBlockName)) {
        torchCandidates.push({ x: bx, y: by, z: bz, distSq: 0 });
      }
      const distinctSampledNames = new Set<string>();
      for (let dy = -6; dy <= 5; dy += 1) {
        const y = by + dy;
        for (let dx = -8; dx <= 8; dx += 1) {
          for (let dz = -8; dz <= 8; dz += 1) {
            const distSq = dx * dx + dy * dy + dz * dz;
            if (distSq === 0 || distSq > 100) continue;
            const tx = bx + dx;
            const tz = bz + dz;
            const bName = readName(tx, y, tz);
            if (bName === null) continue;
            if (distinctSampledNames.size < 3) distinctSampledNames.add(bName);
            if (PLACED_TORCH_BLOCKS.has(bName)) {
              torchCandidates.push({ x: tx, y, z: tz, distSq });
              continue;
            }
            if (!isNotableSnapshotBlock(bName)) continue;
            let list = notableCandidates.get(bName);
            if (list === undefined) {
              list = [];
              notableCandidates.set(bName, list);
            }
            list.push({ x: tx, y, z: tz, distSq });
          }
        }
      }
      if (torchCandidates.length > 0) {
        torchCandidates.sort(
          (left, right) =>
            left.distSq - right.distSq ||
            left.y - right.y ||
            left.x - right.x ||
            left.z - right.z
        );
        const checkedLimit = Math.min(torchCandidates.length, MAX_TORCH_LOS_CHECKS);
        const visibleTorches: Array<{
          readonly x: number;
          readonly y: number;
          readonly z: number;
          readonly distSq: number;
        }> = [];
        for (let i = 0; i < checkedLimit; i += 1) {
          const candidate = torchCandidates[i]!;
          if (isBlockVisuallyObserved(readName, eye, candidate, readProperties)) {
            visibleTorches.push(candidate);
          }
        }
        if (visibleTorches.length > 0) {
          const formatTorch = (t: {
            readonly x: number;
            readonly y: number;
            readonly z: number;
            readonly distSq: number;
          }): string => {
            const rel =
              t.distSq === 0
                ? ""
                : relativeBearingTag(position, { x: t.x + 0.5, y: t.y, z: t.z + 0.5 });
            return `@(${t.x},${t.y},${t.z}) ${Math.sqrt(t.distSq).toFixed(0)}m${rel.length > 0 ? ` ${rel}` : ""}`;
          };
          if (visibleTorches.length === 1) {
            parts.push(`nearby_torches=1[${formatTorch(visibleTorches[0]!)}]`);
          } else {
            const countLabel =
              torchCandidates.length > MAX_TORCH_LOS_CHECKS
                ? `${visibleTorches.length}+`
                : `${visibleTorches.length}`;
            const nearest = visibleTorches[0]!;
            const farthest = visibleTorches[visibleTorches.length - 1]!;
            parts.push(
              `nearby_torches=${countLabel}[nearest ${formatTorch(nearest)}, farthest ${formatTorch(farthest)}]`
            );
          }
        }
      }
      // A pool can contain distinct fluid levels even when every loaded cell has the same name.
      const hasFluid = notableCandidates.has("water") || notableCandidates.has("lava");
      if (notableCandidates.size > 0 && (distinctSampledNames.size >= 2 || hasFluid)) {
        const notableNearest: Array<MinecraftBlockPosition & {
          name: string;
          distSq: number;
          isSource: boolean;
        }> = [];
        const MAX_LOS_CHECKS_PER_TYPE = 8;
        const isEnclosed = createBlockEnclosureCheck(readName, eye, readProperties);
        for (const [bName, candidates] of notableCandidates) {
          candidates.sort((left, right) => left.distSq - right.distSq);
          const isFluid = bName === "water" || bName === "lava";
          const isCaveVine = isCaveVineBlock(bName);
          const isVisible = isFluid ? isFluidVisuallyObserved : isBlockVisuallyObserved;
          const limit = isFluid
            ? candidates.length
            : Math.min(candidates.length, isCaveVine ? 32 : MAX_LOS_CHECKS_PER_TYPE);
          let sawNonSource = false;
          let sawBarrenVine = false;
          for (let i = 0; i < limit; i += 1) {
            const candidate = candidates[i]!;
            const isSource = isFluid &&
              readFluidLevel(readRaw(candidate.x, candidate.y, candidate.z)) === 0;
            if (sawNonSource && !isSource) continue;
            const hasBerries = isCaveVine &&
              readCaveVineBerriesState(readProperties(candidate.x, candidate.y, candidate.z)) === true;
            if (sawBarrenVine && !hasBerries) continue;
            if (isFluid && isEnclosed(candidate)) continue;
            if (!isVisible(readName, eye, candidate, readProperties)) continue;
            notableNearest.push({ ...candidate, name: bName, isSource });
            if (isFluid) {
              if (isSource) break;
              sawNonSource = true;
            } else if (isCaveVine) {
              if (hasBerries) break;
              sawBarrenVine = true;
            } else {
              break;
            }
          }
        }
        if (notableNearest.length > 0) {
          // Reserve room for visible sources, then display the selected facts by distance.
          notableNearest.sort((a, b) => Number(b.isSource) - Number(a.isSource) || a.distSq - b.distSq);
          const nearestWithinBudget = (limit: number) =>
            notableNearest.slice(0, limit).sort((a, b) => a.distSq - b.distSq);
          if (observedNotables !== undefined) {
            for (const { name, x, y, z } of nearestWithinBudget(NOTABLE_OBSERVATION_BUDGET)) {
              observedNotables.push({
                name,
                position: Object.freeze({ x, y, z }),
              });
            }
          }
          const entries = nearestWithinBudget(NEARBY_SUMMARY_BUDGET).map(({ name, x, y, z, distSq }) => {
            const rel = relativeBearingTag(position, { x: x + 0.5, y, z: z + 0.5 });
            const display = readAnnotatedLabel(name, x, y, z);
            return `${display}@(${x},${y},${z}) ${Math.sqrt(distSq).toFixed(0)}m${rel.length > 0 ? ` ${rel}` : ""}`;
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
  observedAt: number,
  origin: MinecraftObservationOrigin = "local_sensor",
  method = "bot.blockAt"
): MinecraftObservation {
  if (typeof bot.blockAt !== "function") {
    return observation(
      {
        key,
        subject: { kind: "block", position },
        propertyName: key,
        origin,
        method,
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
        origin,
        method,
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
        origin,
        method,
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
        origin,
        method,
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
        origin,
        method,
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
      origin,
      method,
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

interface EntityTraits {
  readonly baby: boolean;
  readonly offHand: string | null;
  readonly mainHand: string | null;
}

// Boolean baby metadata slots in the Minecraft Java 1.20.1 protocol.
const babyMetadataIndices: ReadonlyMap<string, number> = new Map([
  ["piglin", 17],
  ["axolotl", 16],
  ["bee", 16],
  ["camel", 16],
  ["cat", 16],
  ["chicken", 16],
  ["cow", 16],
  ["donkey", 16],
  ["drowned", 16],
  ["fox", 16],
  ["frog", 16],
  ["goat", 16],
  ["hoglin", 16],
  ["horse", 16],
  ["husk", 16],
  ["llama", 16],
  ["mooshroom", 16],
  ["mule", 16],
  ["ocelot", 16],
  ["panda", 16],
  ["parrot", 16],
  ["pig", 16],
  ["polar_bear", 16],
  ["rabbit", 16],
  ["sheep", 16],
  ["skeleton_horse", 16],
  ["sniffer", 16],
  ["strider", 16],
  ["trader_llama", 16],
  ["turtle", 16],
  ["villager", 16],
  ["wandering_trader", 16],
  ["wolf", 16],
  ["zoglin", 16],
  ["zombie", 16],
  ["zombie_horse", 16],
  ["zombie_villager", 16],
  ["zombified_piglin", 16],
]);

function normalizeEntityName(name: string): string {
  return name.trim().toLowerCase().replace(/^minecraft:/, "");
}

function readProtocolSlot(value: unknown, index: number): unknown {
  return Array.isArray(value) ? value[index] : recordOf(value)?.[index];
}

export function isEntityBaby({ name, metadata }: { name?: unknown; metadata?: unknown }): boolean {
  if (typeof name !== "string" || metadata == null) return false;
  const index = babyMetadataIndices.get(normalizeEntityName(name));
  return index !== undefined && readProtocolSlot(metadata, index) === true;
}

/**
 * Conditional neutral mobs are only hostile while provoked. The first version
 * targets the two mobs that dominate live false `observed_hostile` stops
 * (`enderman`, `zombified_piglin`); the remaining names are listed so callers
 * share one vocabulary, but their metadata is only trusted when the generic
 * Mob aggressive flag is readable.
 */
export const CONDITIONAL_NEUTRAL_MOBS: ReadonlySet<string> = new Set([
  "enderman",
  "zombified_piglin",
  "piglin",
  "spider",
  "cave_spider",
  "iron_golem",
  "wolf",
  "bee",
  "polar_bear",
  "llama",
]);

/** Mobility flags byte on every Mob (Java 1.20.1): bit 0x04 = aggressive. */
const MOB_FLAGS_METADATA_INDEX = 15;
const MOB_FLAG_AGGRESSIVE = 0x04;
/** Enderman metadata after the Mob flags byte: screaming, then staring. */
const ENDERMAN_SCREAMING_METADATA_INDEX = 17;
const ENDERMAN_STARING_METADATA_INDEX = 18;

/** Returns true when the transport populated at least one protocol metadata slot. */
function hasObservedProtocolMetadata(metadata: unknown): boolean {
  if (Array.isArray(metadata)) {
    for (let index = 0; index < metadata.length; index += 1) {
      if (metadata[index] !== undefined) return true;
    }
    return false;
  }
  const record = recordOf(metadata);
  if (record === null) return false;
  for (const value of Object.values(record)) {
    if (value !== undefined) return true;
  }
  return false;
}

/** Returns the generic Mob aggressive flag, or null when metadata is unreadable. */
export function readEntityAggression(entity: { metadata?: unknown }): boolean | null {
  if (entity.metadata == null) return null;
  const raw = readProtocolSlot(entity.metadata, MOB_FLAGS_METADATA_INDEX);
  if (raw === undefined) {
    // Minecraft Java 1.20.1 sends sparse entity metadata, omitting slots equal
    // to their protocol default (Mob flags = 0 for right-handed calm mobs).
    // When other metadata slots were delivered, an omitted slot 15 is 0.
    return hasObservedProtocolMetadata(entity.metadata) ? false : null;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return (raw & MOB_FLAG_AGGRESSIVE) !== 0;
}

/** Reads the head armor item name (slot 5) from the player's inventory view. */
export function readHeadEquipmentName(bot: { inventory?: unknown }): string | null {
  const slots = recordOf(bot.inventory)?.slots;
  if (!Array.isArray(slots)) return null;
  const head = recordOf(slots[5]);
  const raw = nonEmptyStringOrNull(head?.name);
  return raw === null ? null : normalizeEntityName(raw);
}

/**
 * Classifies a conditional neutral mob from directly observed metadata.
 * `null` means the transport exposed no aggression evidence, so callers keep
 * their conservative behavior instead of inventing a neutral state.
 */
export function readConditionalNeutralHostility(
  entity: { name?: unknown; metadata?: unknown },
  selfHeadEquipment: string | null
): "provoked" | "unprovoked" | null {
  const name = normalizeEntityName(nonEmptyStringOrNull(entity.name) ?? "");
  if (!CONDITIONAL_NEUTRAL_MOBS.has(name)) return null;
  const aggressive = readEntityAggression(entity);
  if (name === "enderman") {
    const screaming = entity.metadata == null
      ? undefined
      : readProtocolSlot(entity.metadata, ENDERMAN_SCREAMING_METADATA_INDEX);
    const staring = entity.metadata == null
      ? undefined
      : readProtocolSlot(entity.metadata, ENDERMAN_STARING_METADATA_INDEX);
    if (screaming === true || aggressive === true) return "provoked";
    // A carved pumpkin blocks gaze-based provocation, so a staring flag alone
    // (when not screaming or aggressive) is unprovoked while the pumpkin is worn.
    if (staring === true) return selfHeadEquipment === "carved_pumpkin" ? "unprovoked" : "provoked";
    if (screaming === false && staring === false) return "unprovoked";
  }
  if (aggressive === null) return null;
  return aggressive ? "provoked" : "unprovoked";
}

export function readEntityHandItemName(
  entity: { name?: unknown; equipment?: unknown; heldItem?: unknown },
  hand: "main" | "off"
): string | null {
  const slotItem = recordOf(readProtocolSlot(entity.equipment, hand === "main" ? 0 : 1));
  const name = nonEmptyStringOrNull(slotItem?.name);
  return hand === "main" ? name ?? nonEmptyStringOrNull(recordOf(entity.heldItem)?.name) : name;
}

interface CollectedEntities {
  readonly samples: readonly EntitySample[];
  /** False when any entry could not be read as an id + position. */
  readonly complete: boolean;
}

function sanitizePlayerUsername(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = Array.from(
    raw
      .replace(/\u00a7.|\u00a7/gu, "")
      .replace(/[\t\n\v\f\r]+/g, " ")
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .replace(/\s+/g, " ")
      .trim()
  )
    .slice(0, 48)
    .join("")
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function spectatorNamesOf(rawPlayers: unknown): ReadonlySet<string> {
  if (!isRecord(rawPlayers)) return new Set();
  const names = new Set<string>();
  for (const [key, rawEntry] of Object.entries(rawPlayers)) {
    if (!isRecord(rawEntry) || rawEntry.gamemode !== 3) continue;
    const candidate = sanitizePlayerUsername(
      typeof rawEntry.username === "string" && rawEntry.username.trim().length > 0
        ? rawEntry.username
        : key
    );
    if (candidate !== null) names.add(candidate.toLowerCase());
  }
  return names;
}

/**
 * Long-range perception radius for aerial, boss, and objective entities that
 * would otherwise stay outside the default ground-level snapshot radius.
 */
const LONG_RANGE_AERIAL_ENTITY_RADIUS: ReadonlyMap<string, number> = new Map([
  ["ghast", 64], // keep 64 to preserve the existing ghast boundary behaviour
  ["ender_dragon", 96],
  ["end_crystal", 96],
  ["ender_crystal", 96],
  ["wither", 96],
]);

/**
 * Strict-LOS extended radii for village landmark entities when capturing with
 * default snapshot bounds. Entities beyond `DEFAULT_RADIUS` are only kept when
 * line of sight is verified clear against loaded terrain (zero x-ray).
 */
const LONG_RANGE_LANDMARK_ENTITY_RADIUS: ReadonlyMap<string, number> = new Map([
  ["villager", 48],
  ["iron_golem", 48],
]);

/** Body-height fallback when the SDK does not expose an entity height. */
const AERIAL_ENTITY_DEFAULT_HEIGHT: ReadonlyMap<string, number> = new Map([
  ["ghast", 4],
  ["end_crystal", 2],
  ["ender_crystal", 2],
  ["ender_dragon", 8],
]);

/** Body-width fallback when the SDK does not expose an entity width. */
const AERIAL_ENTITY_DEFAULT_WIDTH: ReadonlyMap<string, number> = new Map([
  ["ghast", 4],
  ["end_crystal", 2],
  ["ender_crystal", 2],
  ["ender_dragon", 16],
]);

/**
 * Entities whose presence changes the immediate decision context even when a
 * closer mob exists: boss objectives, aerial threats, and their projectiles.
 */
const HIGH_PRIORITY_THREAT_NAMES = new Set([
  "ender_dragon", "wither", "end_crystal", "ender_crystal", "ghast",
  "fireball", "dragon_fireball", "wither_skull",
]);

const NEARBY_CLUTTER_NAMES = new Set([
  "item", "item_stack", "experience_orb",
  "arrow", "spectral_arrow", "small_fireball", "trident", "snowball", "egg",
  "llama_spit", "shulker_bullet", "wither_skull", "dragon_fireball", "potion",
  "ender_pearl", "fishing_bobber", "firework_rocket", "experience_bottle",
]);

/**
 * Orders nearby entities for bounded summaries and observation budgets:
 * 0 = immediate threat or objective, 1 = hostile, 2 = neutral/passive,
 * 3 = dropped items, projectiles, and other clutter. High-priority projectile
 * names are checked before the clutter lookup so a dragon fireball or wither
 * skull is never ranked below drops.
 */
function entityThreatTier(
  name: string,
  type: string,
  kind: unknown,
  distance: number,
  isDropped: boolean
): number {
  if (
    HIGH_PRIORITY_THREAT_NAMES.has(name) ||
    name === "player" ||
    type === "player" ||
    ((type === "hostile" || kind === "Hostile mobs") && distance <= 12)
  ) {
    return 0;
  }
  if (type === "hostile" || kind === "Hostile mobs") return 1;
  if (
    isDropped ||
    NEARBY_CLUTTER_NAMES.has(name) ||
    NEARBY_CLUTTER_NAMES.has(type) ||
    type === "projectile" ||
    type === "object" ||
    type === "orb"
  ) {
    return 3;
  }
  return 2;
}

function collectEntities(
  raw: unknown,
  selfPosition: MinecraftVec3 | null,
  selfEntityId: number | null,
  radius: number,
  rawPlayers?: unknown,
  allowExtendedVisibleRadius = false
): CollectedEntities {
  if (!isRecord(raw)) return { samples: [], complete: false };
  const entries = Object.values(raw);
  if (selfPosition === null) {
    // Without a self position, proximity cannot be decided. An empty record is
    // still a readable "no entities" fact; a non-empty one is incomplete.
    return { samples: [], complete: entries.length === 0 };
  }
  const spectators = spectatorNamesOf(rawPlayers);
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
    if (value.gamemode === 3) continue;
    const playerUsername = sanitizePlayerUsername(value.username);
    if (playerUsername !== null && spectators.has(playerUsername.toLowerCase())) {
      continue;
    }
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
    const rawEntityName = normalizeEntityName(nonEmptyStringOrNull(value.name) ?? "");
    const aerialRadius = rawEntityName.length > 0
      ? LONG_RANGE_AERIAL_ENTITY_RADIUS.get(rawEntityName)
      : undefined;
    const landmarkRadius =
      allowExtendedVisibleRadius && rawEntityName.length > 0
        ? LONG_RANGE_LANDMARK_ENTITY_RADIUS.get(rawEntityName)
        : undefined;
    const extendedRadius = aerialRadius ?? landmarkRadius;
    const effectiveRadius =
      radius > 0 && extendedRadius !== undefined ? Math.max(radius, extendedRadius) : radius;
    if (distance > effectiveRadius) continue;
    seen.add(id);
    samples.push({ id, entity: value, position, distance });
  }
  samples.sort((left, right) => left.distance - right.distance || left.id - right.id);
  return { samples, complete: skipped === 0 };
}

function entityObservations(
  sample: EntitySample & EntityTraits,
  observedAt: number,
  leashedTo: string | null,
  barrier: MinecraftEntityPathBarrier | null,
  selfHeadEquipment: string | null
): readonly MinecraftObservation[] {
  const keyPrefix = `entity.${sample.id}`;
  const subject: MinecraftObservationSubject = { kind: "entity", entityId: String(sample.id) };
  const type = nonEmptyStringOrNull(sample.entity.type);
  const name = nonEmptyStringOrNull(sample.entity.name);
  const uuid = nonEmptyStringOrNull(
    (sample.entity as { readonly uuid?: unknown }).uuid
  )?.toLowerCase() ?? null;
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
  if (uuid !== null) {
    observations.push(
      observation(
        {
          key: `${keyPrefix}.uuid`,
          subject,
          propertyName: "entity.uuid",
          origin: "local_sensor",
          method: "bot.entities",
          value: { type: "string", value: uuid },
        },
        observedAt
      )
    );
  }
  const entityHeight = finiteNumberOrNull(sample.entity.height);
  if (entityHeight !== null && entityHeight > 0) {
    observations.push(
      observation(
        {
          key: `${keyPrefix}.height`,
          subject,
          propertyName: "entity.height",
          origin: "local_sensor",
          method: "bot.entities",
          value: { type: "number", value: entityHeight, unit: "block" },
        },
        observedAt
      )
    );
  }
  const entityWidth = finiteNumberOrNull(sample.entity.width);
  if (entityWidth !== null && entityWidth > 0) {
    observations.push(
      observation(
        {
          key: `${keyPrefix}.width`,
          subject,
          propertyName: "entity.width",
          origin: "local_sensor",
          method: "bot.entities",
          value: { type: "number", value: entityWidth, unit: "block" },
        },
        observedAt
      )
    );
  }
  if (leashedTo !== null) {
    observations.push(observation({
      key: `${keyPrefix}.leashed_to`,
      subject,
      propertyName: "entity.leashed_to",
      origin: leashedTo === "self" ? "touch_or_interaction" : "current_view",
      method: "protocol.attach_entity",
      value: { type: "string", value: leashedTo },
    }, observedAt));
  }
  if (sample.baby) {
    observations.push(observation({
      key: `${keyPrefix}.baby`, subject, propertyName: "entity.baby",
      origin: "reported", method: "entity.metadata", value: { type: "boolean", value: true },
    }, observedAt));
  }
  for (const [hand, name] of [["off_hand", sample.offHand], ["main_hand", sample.mainHand]] as const) {
    if (name === null) continue;
    observations.push(observation({
      key: `${keyPrefix}.${hand}`, subject, propertyName: `entity.${hand}`,
      origin: "local_sensor", method: "entity.equipment", value: { type: "string", value: name },
    }, observedAt));
  }
  if (barrier !== null) {
    observations.push(observation({
      key: `${keyPrefix}.barrier`,
      subject,
      propertyName: "entity.barrier",
      origin: "local_sensor",
      method: "bot.blockAt",
      value: { type: "json", schemaId: "minecraft.entity_barrier.v1", value: barrier },
    }, observedAt));
  }
  const category = sample.entity.kind;
  if (category === "Hostile mobs" || category === "Passive mobs") {
    observations.push(observation({
      key: `${keyPrefix}.category`, subject, propertyName: "entity.category",
      origin: "reported", method: "entity.kind", value: { type: "string", value: category },
    }, observedAt));
  }
  // Conditional neutral mobs stay neutral until directly observed otherwise.
  // The sample carries only metadata the SDK exposed; no state is inferred.
  const normalizedName = normalizeEntityName(name ?? "");
  if (CONDITIONAL_NEUTRAL_MOBS.has(normalizedName)) {
    const aggressive = readEntityAggression(sample.entity);
    if (aggressive !== null) {
      observations.push(observation({
        key: `${keyPrefix}.aggressive`, subject, propertyName: "entity.aggressive",
        origin: "local_sensor", method: "entity.metadata[15]",
        value: { type: "boolean", value: aggressive },
      }, observedAt));
    }
    const hostility = readConditionalNeutralHostility(
      { name: normalizedName, metadata: sample.entity.metadata },
      selfHeadEquipment
    );
    observations.push(
      hostility === null
        ? observation({
            key: `${keyPrefix}.hostility`, subject, propertyName: "entity.hostility",
            origin: "local_sensor", method: "entity.metadata", status: "unknown",
            diagnostic: "conditional neutral aggression metadata is unavailable",
          }, observedAt)
        : observation({
            key: `${keyPrefix}.hostility`, subject, propertyName: "entity.hostility",
            origin: "local_sensor", method: "entity.metadata",
            value: { type: "enum", value: hostility, namespace: "minecraft" },
          }, observedAt)
    );
  }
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

const YAW_COMPASS_LABELS = [
  "N(-Z)",
  "NE(+X,-Z)",
  "E(+X)",
  "SE(+X,+Z)",
  "S(+Z)",
  "SW(-X,+Z)",
  "W(-X)",
  "NW(-X,-Z)",
] as const;

/**
 * Format a Mineflayer radian yaw (0=N/-Z, -PI/2=E/+X, +-PI=S/+Z, +PI/2=W/-X)
 * as an explicit compass-and-axis tag so callers do not confuse it with vanilla F3 yaw.
 */
export function formatYawFacing(yaw: number): string {
  const twoPi = Math.PI * 2;
  const clockwiseFromNorth = (((-yaw) % twoPi) + twoPi) % twoPi;
  const octant = Math.floor((clockwiseFromNorth + Math.PI / 8) / (Math.PI / 4)) % 8;
  return YAW_COMPASS_LABELS[octant]!;
}

/** Describe Mineflayer pitch (>0 up, <0 down, ~0 level) in plain factual terms. */
export function formatPitchTilt(pitch: number): "up" | "down" | "level" {
  if (pitch > 0.1) return "up";
  if (pitch < -0.1) return "down";
  return "level";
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
  observedAt: number,
  status?: { foods: Record<string, unknown> | null }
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
  const edibleItems: MinecraftCarriedEdibleItem[] = [];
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
    const potion = potionEffectOf(slot);
    const potionNote = potion === null ? "" : ` (${potion})`;
    const enchanted = slot.enchants;
    const enchantLabels = enchantmentLabelsOf(enchanted);
    const enchantNote = formatEnchantmentBracket(enchantLabels);
    if (index >= 9 && status?.foods && Object.hasOwn(status.foods, name)) {
      edibleItems.push(buildCarriedEdibleEntry(index, name, count, status.foods));
    }
    const slotLabel = index === 45 ? `s${index} off-hand` : `s${index}`;
    summaryParts.push(`${name} x${count}${potionNote}${enchantNote}${durabilityNote} [${slotLabel}]`);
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
              ...(enchantLabels !== null && enchantLabels.length > 0
                ? { enchants: enchantLabels }
                : {}),
              ...(customName === null ? {} : { customName }),
              ...(potion === null ? {} : { potion }),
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
  if (status !== undefined && unreadable === 0 && sampleCount === MAX_INVENTORY_SLOTS) {
    observations.push(numberObservation("inventory.empty_usable_slots", { kind: "self" }, "inventory.empty_usable_slots",
      "reported", "bot.inventory.slots[9..44]", emptyUsable, undefined, observedAt));
    if (status.foods !== null) {
      observations.push(observation({
        key: "inventory.carried_edible_items", subject: { kind: "self" }, propertyName: "inventory.carried_edible_items",
        origin: "reported", method: "bot.inventory.slots + bot.registry.foodsByName",
        value: { type: "json", schemaId: "minecraft.carried_edible_items.v1", value: edibleItems },
      }, observedAt));
    }
  }
  const emptyHint =
    emptyUsable > 0
      ? `${emptyUsable} empty, e.g. ${emptyUsableSlots.map((slotIndex) => `s${slotIndex}`).join(",")}`
      : "0 empty slots in 9..44 (existing partial stacks up to 64/16 still absorb matching drops; 1 empty slot holds up to 64 of a new stackable item; mining/tunneling works at 0 empty when unwanted drops do not need to be picked up)";
  const summaryText =
    summaryParts.length === 0
      ? `empty (${emptyHint})`
      : `${summaryParts.join(", ")} (${emptyHint})`;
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
      const targetName = blockNameOf(target);
      const targetPos = blockPositionOf(target);
      const targetProps = blockPropertiesOf(target);
      if (targetName !== null && targetPos !== null && targetProps !== null) {
        // Companion complete block-state observation so spatial ingestion
        // records cursor-viewed blocks with full properties instead of
        // poisoning them as state-incomplete (`minecraft.block_hit.v1`).
        observations.push(
          observation(
            {
              key: "view.target_block_state",
              subject: { kind: "block", position: targetPos },
              propertyName: "view.target_block_state",
              origin: "current_view",
              method: "bot.blockAtCursor",
              value: {
                type: "json",
                schemaId: "minecraft.block_state.v1",
                value: { name: targetName, properties: targetProps },
              },
            },
            observedAt
          )
        );
      }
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

function heldCrossbowOf(heldItem: unknown): MinecraftObservationSnapshot["heldCrossbow"] {
  const item = recordOf(heldItem);
  if (item?.name !== "crossbow") return;
  if (item.nbt === undefined || item.nbt === null) return "uncharged";
  const tags = recordOf(recordOf(item.nbt)?.value);
  if (tags === null) return "unknown";
  const charged = recordOf(tags.Charged)?.value;
  if (tags.Charged === undefined || charged === 0) return "uncharged";
  if (charged !== 1) return "unknown";
  const list = recordOf(recordOf(tags.ChargedProjectiles)?.value)?.value;
  if (!Array.isArray(list) || list.length === 0) return "unknown";
  return list.every((entry) => {
    const id = recordOf(recordOf(entry)?.id)?.value;
    return id === "minecraft:arrow" || id === "minecraft:spectral_arrow" || id === "minecraft:tipped_arrow";
  }) ? "arrow" : "other";
}

function entityTrackingCheck(input: CaptureMinecraftSnapshotInput) {
  const id = input.options?.checkEntityTrackedId;
  if (id === undefined || !Number.isInteger(id) || id < 0) return;
  const entities = input.onlineState === "online" ? input.bot?.entities : undefined;
  if (!isRecord(entities)) return { checkedEntityTracked: null };
  const entity = entities[id];
  return { checkedEntityTracked: isRecord(entity) && entity.isValid !== false };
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
    ...entityTrackingCheck(input),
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
function assertSampleCells(cells: unknown, limit: number, option = "sampleCells"): void {
  if (cells === undefined) return;
  if (!Array.isArray(cells) || cells.length > limit) {
    throw new TypeError(`snapshot ${option} must contain at most ${limit} cells`);
  }
  for (const cell of cells) {
    if (
      !isRecord(cell) ||
      !Number.isInteger(cell.x) ||
      !Number.isInteger(cell.y) ||
      !Number.isInteger(cell.z)
    ) {
      throw new TypeError(`snapshot ${option} must be integer block positions`);
    }
  }
}

/** Internal navigation capture of a single standing target volume. */
export function standingTargetSnapshotOptions(sampleCells: readonly MinecraftBlockPosition[]): MinecraftSnapshotOptions {
  return Object.freeze({ radius: 0, maxEntities: 0, sampleCells, [STANDING_TARGET_SNAPSHOT]: true });
}

export function captureMinecraftSnapshot(
  input: CaptureMinecraftSnapshotInput
): MinecraftObservationSnapshot {
  const standingTarget = input.options !== undefined && STANDING_TARGET_SNAPSHOT in input.options;
  const { radius, maxEntities } = standingTarget ? { radius: 0, maxEntities: 0 } : resolveSnapshotBounds(input.options);
  assertSampleCells(input.options?.sampleCells, standingTarget ? MAX_STANDING_TARGET_SAMPLES : 16);
  assertSampleCells(input.options?.verifiedViewCells, 128, "verifiedViewCells");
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
  const worldDaylight = readObservedWorldDaylight(bot);
  if (worldDaylight.daylight !== null && (dimension === "overworld" || dimension === "unknown")) {
    observations.push(
      observation(
        {
          key: "environment.daylight",
          subject: { kind: "world" },
          propertyName: "environment.daylight",
          origin: "reported",
          method: "bot.time",
          value: { type: "enum", value: worldDaylight.daylight, namespace: "minecraft" },
        },
        observedAt
      )
    );
  }
  if (
    input.options?.includePlayerStatus === true &&
    worldDaylight.timeOfDayTicks !== null &&
    (dimension === "overworld" || dimension === "unknown")
  ) {
    observations.push(
      observation(
        {
          key: "environment.time_of_day_ticks",
          subject: { kind: "world" },
          propertyName: "environment.time_of_day_ticks",
          origin: "reported",
          method: "bot.time",
          value: { type: "number", value: worldDaylight.timeOfDayTicks },
        },
        observedAt
      )
    );
  }
  if (worldDaylight.weather !== null && (dimension === "overworld" || dimension === "unknown")) {
    observations.push(
      observation(
        {
          key: "environment.weather",
          subject: { kind: "world" },
          propertyName: "environment.weather",
          origin: "reported",
          method: "bot.isRaining",
          value: { type: "enum", value: worldDaylight.weather, namespace: "minecraft" },
        },
        observedAt
      )
    );
  }

  const entity = selfEntityView(bot);
  const selfEntityId = input.selfEntityId ?? selfEntityIdOf(bot);
  const { leashHolders } = input;
  const posePendingSync = input.posePendingDimensionSync === true;
  const poseSyncDiagnostic = "waiting for post-dimension-change position sync";
  const mountedVehicle = posePendingSync ? null : readMountedVehicle(bot);
  const mountedVehiclePosition = mountedVehicle?.position ?? null;
  const mountedVehicleVelocity = mountedVehicle?.velocity ?? null;
  const ridingLabel =
    mountedVehicle === null
      ? null
      : `${mountedVehicle.name ?? mountedVehicle.type ?? "vehicle"}#${mountedVehicle.id}`;
  const position =
    posePendingSync || entity === null
      ? null
      : mountedVehiclePosition ?? vec3OrNull(entity.position);
  const eyeHeight = posePendingSync || entity === null ? null : finiteNumberOrNull(entity.eyeHeight);
  observations.push(
    posePendingSync
      ? observation(
          {
            key: "self.position",
            subject: { kind: "self" },
            propertyName: "self.position",
            origin: "local_sensor",
            method: "bot.entity.position",
            status: "unknown",
            diagnostic: poseSyncDiagnostic,
          },
          observedAt
        )
      : selfVec3(
          "self.position",
          "self.position",
          mountedVehiclePosition ?? entity?.position,
          mountedVehiclePosition !== null ? "bot.vehicle.position" : "bot.entity.position",
          observedAt
        )
  );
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
          ...(posePendingSync ? { diagnostic: poseSyncDiagnostic } : {}),
        },
        observedAt
      )
    );
  }
  observations.push(
    posePendingSync
      ? observation(
          {
            key: "self.velocity",
            subject: { kind: "self" },
            propertyName: "self.velocity",
            origin: "local_sensor",
            method: "bot.entity.velocity",
            status: "unknown",
            diagnostic: poseSyncDiagnostic,
          },
          observedAt
        )
      : selfVec3(
          "self.velocity",
          "self.velocity",
          mountedVehicleVelocity ?? entity?.velocity,
          mountedVehicleVelocity !== null ? "bot.vehicle.velocity" : "bot.entity.velocity",
          observedAt
        )
  );
  observations.push(
    posePendingSync
      ? observation(
          {
            key: "self.yaw",
            subject: { kind: "self" },
            propertyName: "self.yaw",
            origin: "local_sensor",
            method: "bot.entity.yaw",
            status: "unknown",
            diagnostic: poseSyncDiagnostic,
          },
          observedAt
        )
      : numberObservation("self.yaw", { kind: "self" }, "self.yaw", "local_sensor", "bot.entity.yaw", entity?.yaw, "radian", observedAt)
  );
  observations.push(
    posePendingSync
      ? observation(
          {
            key: "self.pitch",
            subject: { kind: "self" },
            propertyName: "self.pitch",
            origin: "local_sensor",
            method: "bot.entity.pitch",
            status: "unknown",
            diagnostic: poseSyncDiagnostic,
          },
          observedAt
        )
      : numberObservation("self.pitch", { kind: "self" }, "self.pitch", "local_sensor", "bot.entity.pitch", entity?.pitch, "radian", observedAt)
  );
  observations.push(
    posePendingSync
      ? observation(
          {
            key: "self.on_ground",
            subject: { kind: "self" },
            propertyName: "self.on_ground",
            origin: "local_sensor",
            method: "bot.entity.onGround",
            status: "unknown",
            diagnostic: poseSyncDiagnostic,
          },
          observedAt
        )
      : booleanObservation("self.on_ground", { kind: "self" }, "self.on_ground", "local_sensor", "bot.entity.onGround", entity?.onGround, observedAt)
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
  if (bot.experience !== undefined) {
    observations.push(
      numberObservation("self.xp_level", { kind: "self" }, "self.xp_level", "reported", "bot.experience.level", readOwnXpLevel(bot), undefined, observedAt)
    );
  }
  observations.push(
    booleanObservation("self.alive", { kind: "self" }, "self.alive", "reported", "bot.isAlive", bot.isAlive, observedAt)
  );
  // Java 1.20.1 entity metadata index 0 is the shared flags byte; bit 0 means on fire.
  const metadata = entity?.metadata;
  const sharedFlags = Array.isArray(metadata) ? metadata[0] : recordOf(metadata)?.["0"];
  if (typeof sharedFlags === "number" && Number.isInteger(sharedFlags)) {
    observations.push(booleanObservation("self.on_fire", { kind: "self" }, "self.on_fire",
      "reported", "bot.entity.metadata[0]", (sharedFlags & 1) !== 0, observedAt));
  }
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
      input.options?.verifiedViewCells === undefined &&
      (input.options?.navigationSampleRadius ?? 0) === 0);
  const observedNotables: ObservedNotableBlock[] =
    includeNotableBlocks && input.options?.includeNotableBlockObservations === true
      ? []
      : undefined!;
  observations.push(vehicleObservation(bot, observedAt));
  let snapshotBlockCache: SnapshotBlockCache | undefined;
  if (position !== null) {
    const bx = Math.floor(position.x);
    const by = Math.floor(position.y + 0.15);
    const bz = Math.floor(position.z);
    snapshotBlockCache = createSnapshotBlockCache(bot, bx, by, bz);
  }
  const observedBiome =
    position !== null
      ? readObservedBiome(
          bot,
          snapshotBlockCache?.readRaw(
            Math.floor(position.x),
            Math.floor(position.y + 0.15),
            Math.floor(position.z),
          ) ?? null,
          position,
        )
      : null;
  observations.push(
    selfStatusSummaryObservation(
      bot,
      entity,
      position,
      observedAt,
      {
        selfEntityId,
        leashHolders,
        deflecting: input.deflecting,
        personalRespawn: input.personalRespawn,
        lastDeath: input.lastDeath,
      },
      targetBlockObs,
      includeNotableBlocks,
      observedNotables,
      snapshotBlockCache,
      dimension,
      observedBiome?.name ?? null,
      ridingLabel
    )
  );
  if (observedBiome !== null) {
    observations.push(
      observation(
        {
          key: "self.biome",
          subject: { kind: "self" },
          propertyName: "self.biome",
          origin: "reported",
          method: observedBiome.method,
          value: { type: "string", value: observedBiome.name },
        },
        observedAt
      )
    );
  }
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
  observations.push(headEquipmentObservation(bot, observedAt));
  const { shieldBlocking } = input;
  const blockingLabel = shieldBlocking === undefined ? undefined : `blocking=${shieldBlocking ?? "unknown"}`;
  observations.push(heldItemSummaryObservation(bot, observedAt, blockingLabel));
  if (shieldBlocking !== undefined) {
    const key = "self.shield_blocking";
    observations.push(observation({
      key,
      subject: { kind: "self" },
      propertyName: key,
      origin: "local_sensor",
      method: "actions.blocking",
      ...(shieldBlocking === null
        ? { status: "unknown", diagnostic: "sustained shield release unconfirmed" }
        : { value: { type: "boolean", value: shieldBlocking } }),
    }, observedAt));
  }
  if (input.floating !== undefined) {
    const key = "self.floating";
    observations.push(observation({
      key,
      subject: { kind: "self" },
      propertyName: key,
      origin: "local_sensor",
      method: "actions.floating",
      ...(input.floating === null
        ? { status: "unknown", diagnostic: "sustained float release unconfirmed" }
        : { value: { type: "boolean", value: input.floating } }),
    }, observedAt));
  }
  if (input.deflecting !== undefined) {
    const key = "self.deflecting";
    observations.push(observation({
      key,
      subject: { kind: "self" },
      propertyName: key,
      origin: "local_sensor",
      method: "actions.deflecting",
      ...(input.deflecting === null
        ? { status: "unknown", diagnostic: "sustained deflection guard state unknown" }
        : { value: { type: "boolean", value: input.deflecting } }),
    }, observedAt));
  }

  const playerStatusRequested = input.options?.includePlayerStatus === true;
  const inventory = inventoryObservations(bot.inventory, observedAt, playerStatusRequested
    ? { foods: recordOf(recordOf(bot.registry)?.foodsByName) } : undefined);
  if (playerStatusRequested) {
    const maxHealth = effectiveEntityAttribute(entity, "max_health", 1, 1024);
    observations.push(numberObservation("self.max_health", { kind: "self" }, "self.max_health",
      "reported", "bot.entity.attributes.generic.max_health", maxHealth, undefined, observedAt));
  }
  observations.push(...inventory.observations);

  // Reserve the entity count, nearby summary, cursor and body-block samples
  // appended after entities so the whole snapshot stays under MAX_OBSERVATIONS.
  const entityBudget = Math.max(0, MAX_OBSERVATIONS - observations.length - 6);
  const leashedToOf = (id: number): string | null => {
    const holderId = leashHolders?.get(id);
    return holderId === undefined ? null : leashHolderLabel(holderId, selfEntityId, bot.entities);
  };
  const allowExtendedVisibleRadius = input.options?.radius === undefined;
  const entities = collectEntities(
    bot.entities,
    position,
    selfEntityId,
    radius,
    (bot as { readonly players?: unknown }).players,
    allowExtendedVisibleRadius
  );
  const vehicleId =
    isRecord(bot.vehicle) && isFiniteNumber(bot.vehicle.id)
      ? Math.trunc(bot.vehicle.id)
      : null;
  const shootTargetId = input.options?.shootTargetId;
  const shotSample = entities.samples.find((sample) => sample.id === shootTargetId);
  const shotName = shotSample === undefined
    ? ""
    : normalizeEntityName(nonEmptyStringOrNull(shotSample.entity.name) ?? "");
  const shotHeight = shotSample === undefined
    ? null
    : finiteNumberOrNull(shotSample.entity.height) ??
      AERIAL_ENTITY_DEFAULT_HEIGHT.get(shotName) ?? null;
  let shotOccluded = false;
  let shotTerrainOccluded = false;
  let shotOccludedBy: MinecraftEntityPathBarrier | null = null;
  // Zero-x-ray guard: entities only admitted via extended visible radius
  // (> `radius` and not an aerial boss/crystal or active shot target) must
  // never pass when line-of-sight verification cannot run.
  const requiresStrictLineOfSight = (sample: EntitySample): boolean => {
    if (sample.distance <= radius) return false;
    if (sample === shotSample) return false;
    if (vehicleId !== null && sample.id === vehicleId) return false;
    const name = normalizeEntityName(nonEmptyStringOrNull(sample.entity.name) ?? "");
    return !LONG_RANGE_AERIAL_ENTITY_RADIUS.has(name);
  };
  const samples =
    position !== null && typeof bot.blockAt === "function" && snapshotBlockCache !== undefined
      ? (() => {
          const eye = {
            x: position.x,
            y: position.y + (finiteNumberOrNull(entity?.eyeHeight) ?? 1.62),
            z: position.z,
          };
          const readBlockName = snapshotBlockCache.readName;
          if (shotSample !== undefined) {
            const shotWidth =
              finiteNumberOrNull(shotSample.entity.width) ??
              AERIAL_ENTITY_DEFAULT_WIDTH.get(shotName) ??
              null;
            const terrainOccluder = findEntityTerrainOccluder(readBlockName, eye, shotSample.position, shotHeight, shotWidth);
            shotTerrainOccluded = terrainOccluder !== null;
            // A caged crystal stays visually visible but an arrow cannot reach it.
            const cageBarrier =
              shotName === "end_crystal" || shotName === "ender_crystal"
                ? findCrystalEnclosureBarrier(readBlockName, eye, shotSample.position)
                : null;
            shotOccludedBy = terrainOccluder ?? cageBarrier;
            shotOccluded = shotOccludedBy !== null;
          }
          const eyeBlockName = readBlockName(
            Math.floor(eye.x),
            Math.floor(eye.y),
            Math.floor(eye.z)
          );
          if (eyeBlockName === null || isOpaqueOcclusionBlock(eyeBlockName)) {
            return entities.samples.filter((sample) => !requiresStrictLineOfSight(sample));
          }
          return entities.samples.filter((sample) => {
            if (vehicleId !== null && sample.id === vehicleId) return true;
            // A lead held by the player establishes direct contact through occlusion.
            if (selfEntityId !== null && leashHolders?.get(sample.id) === selfEntityId) return true;
            // Visibility ignores a transparent cage: only opaque terrain hides it.
            if (sample === shotSample) return !shotTerrainOccluded;
            const sampleName = normalizeEntityName(nonEmptyStringOrNull(sample.entity.name) ?? "");
            const height =
              finiteNumberOrNull(sample.entity.height) ??
              AERIAL_ENTITY_DEFAULT_HEIGHT.get(sampleName) ??
              null;
            const width =
              finiteNumberOrNull(sample.entity.width) ??
              AERIAL_ENTITY_DEFAULT_WIDTH.get(sampleName) ??
              null;
            return !isEntityOccludedByTerrain(
              readBlockName,
              eye,
              sample.position,
              height,
              width
            );
          });
        })()
      : entities.samples.filter((sample) => !requiresStrictLineOfSight(sample));
  const visibleShot = shotSample !== undefined && samples.includes(shotSample);
  const shotVelocity = visibleShot ? vec3OrNull(shotSample.entity.velocity) : null;
  const rawShot = shootTargetId === undefined ? null : recordOf(recordOf(bot.entities)?.[shootTargetId]);
  const rawShotPosition = rawShot?.isValid === false ? null : vec3OrNull(rawShot?.position);
  const rawShotName = normalizeEntityName(nonEmptyStringOrNull(rawShot?.name) ?? "");
  // Long-range aerial objectives remain in range for the same distance the
  // snapshot collected them at, instead of being falsely flagged at 64 blocks.
  const shotRangeBound = Math.max(64, LONG_RANGE_AERIAL_ENTITY_RADIUS.get(rawShotName) ?? 64);
  const shotTarget = shootTargetId === undefined ? undefined : {
    outOfRange: position !== null && rawShotPosition !== null &&
      Math.hypot(rawShotPosition.x - position.x, rawShotPosition.y - position.y, rawShotPosition.z - position.z) > shotRangeBound,
    occluded: shotOccluded,
    ...(shotOccludedBy === null ? {} : { occludedBy: shotOccludedBy }),
    ...(visibleShot && shotHeight !== null ? { height: shotHeight } : {}),
    ...(shotVelocity === null ? {} : { velocity: shotVelocity }),
  };
  // Rank every visible sample once by threat, then distance, so a distant
  // boss/objective is never crowded out by nearer mobs or drops. Both the
  // per-entity observation budget and the nearby summary consume this order.
  const rankedSamples = samples.map((sample) => {
    const { entity } = sample;
    const name = normalizeEntityName(nonEmptyStringOrNull(entity.name) ?? "");
    const type = normalizeEntityName(nonEmptyStringOrNull(entity.type) ?? "");
    const dropped = droppedItemOf(entity);
    return {
      sample,
      dropped,
      tier: entityThreatTier(name, type, entity.kind, sample.distance, dropped !== null),
    };
  }).sort((left, right) =>
    left.tier - right.tier ||
    left.sample.distance - right.sample.distance ||
    left.sample.id - right.sample.id
  );
  const orderedSamples = rankedSamples.map(({ sample }) => sample);
  const observedSamples = (visibleShot
    ? [shotSample, ...orderedSamples.filter((sample) => sample !== shotSample)]
    : orderedSamples).slice(0, maxEntities);
  const MAX_NEARBY_SUMMARY = 16;
  const nearbySamples = rankedSamples.slice(0, MAX_NEARBY_SUMMARY);
  const sampledEntities = new Map(
    [...new Set([...observedSamples, ...nearbySamples.map(({ sample }) => sample)])].map((sample) => {
      const { entity } = sample;
      const type = normalizeEntityName(nonEmptyStringOrNull(entity.type) ?? "");
      const name = normalizeEntityName(nonEmptyStringOrNull(entity.name) ?? "");
      const hasMobTraits = type !== "player" && type !== "item" &&
        name !== "player" && name !== "item" && name !== "item_stack";
      return [sample.id, {
        ...sample,
        baby: hasMobTraits && isEntityBaby(entity),
        offHand: hasMobTraits ? readEntityHandItemName(entity, "off") : null,
        mainHand: hasMobTraits ? readEntityHandItemName(entity, "main") : null,
      }] as const;
    })
  );
  const barriers = new Map<number, MinecraftEntityPathBarrier>();
  if (position !== null && snapshotBlockCache !== undefined) {
    const { readName, readRaw } = snapshotBlockCache;
    const readProperties = (x: number, y: number, z: number) => readBlockPropsSafe(readRaw(x, y, z));
    for (const sample of sampledEntities.values()) {
      if (sample.id === vehicleId) continue;
      if (sample.distance <= 16) {
        const barrier = findDirectPathBarrier(readName, position, sample.position, readProperties);
        if (barrier !== null) barriers.set(sample.id, barrier);
        continue;
      }
      // Distant caged crystals: the transparent cage is invisible to the walk
      // barrier sampler, so report the viewer-facing cage wall as the barrier.
      if (sample.distance <= 96) {
        const name = normalizeEntityName(nonEmptyStringOrNull(sample.entity.name) ?? "");
        if (name === "end_crystal" || name === "ender_crystal") {
          const barrier = findCrystalEnclosureBarrier(readName, position, sample.position);
          if (barrier !== null) barriers.set(sample.id, barrier);
        }
      }
    }
  }
  let observedEntities = 0;
  let remainingEntityBudget = entityBudget;
  const selfHeadEquipment = readHeadEquipmentName(bot);
  for (const { id } of observedSamples) {
    const facts = entityObservations(
      sampledEntities.get(id)!,
      observedAt,
      leashedToOf(id),
      barriers.get(id) ?? null,
      selfHeadEquipment
    );
    if (facts.length > remainingEntityBudget) break;
    observations.push(...facts);
    remainingEntityBudget -= facts.length;
    observedEntities++;
  }
  if (isRecord(bot.entities)) {
    const nearbyParts = nearbySamples.map(({ sample: { id }, dropped }) => {
      const sample = sampledEntities.get(id)!;
      const baseLabel =
        dropped !== null
          ? `item:${dropped.name}x${dropped.count}`
          : (nonEmptyStringOrNull(sample.entity.name) ??
            nonEmptyStringOrNull(sample.entity.type) ??
            "entity");
      const peerName =
        dropped === null ? sanitizePlayerUsername(sample.entity.username) : null;
      const label =
        peerName !== null ? `${baseLabel}(${peerName})` : baseLabel;
      const rel =
        position === null ? "" : relativeBearingTag(position, sample.position);
      const leashedTo = leashedToOf(sample.id);
      const leashTag = leashedTo === null ? "" : `(leashed_to=${leashedTo})`;
      const barrier = barriers.get(sample.id);
      const barrierTag = barrier === undefined
        ? ""
        : ` [behind=${barrier.label}@(${barrier.position.x},${barrier.position.y},${barrier.position.z})]`;
      const babyTag = sample.baby ? " [baby]" : "";
      const offHandTag = sample.offHand === null ? "" : ` [offHand=${sample.offHand}]`;
      return `${label} id=${sample.id}${leashTag} @(${Math.round(sample.position.x)},${Math.round(sample.position.y)},${Math.round(sample.position.z)}) ${sample.distance.toFixed(1)}m${rel.length > 0 ? ` ${rel}` : ""}${barrierTag}${babyTag}${offHandTag}`;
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
    const sampled = new Map<string, string | null>();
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
        const blockName =
          item.status === "observed" &&
          isRecord(item.value.value) &&
          typeof item.value.value.name === "string"
            ? item.value.value.name
            : null;
        sampled.set(
          `${item.subject.position.x},${item.subject.position.y},${item.subject.position.z}`,
          blockName
        );
      }
    }
    if (sampleRadius > 0) {
      const feetY = Math.floor(position.y + 0.15);
      const baseX = Math.floor(position.x);
      const baseZ = Math.floor(position.z);
      // Sample down to dy = -5 (land-search default maxDrop=4 plus the support
      // block beneath it) and up to dy = +5 when sampleRadius >= 4 (4 ascending
      // stair steps plus head/step-up clearance) so neither columnSurfaces nor
      // upward staircase stances hit dangling UNKNOWN headroom gaps.
      const dyMin = -5;
      const dyMax = sampleRadius >= 4 ? 5 : sampleRadius >= 3 ? 4 : 2;
      const minX = baseX - sampleRadius;
      const maxX = baseX + sampleRadius;
      const minY = feetY + dyMin;
      const maxY = feetY + dyMax;
      const minZ = baseZ - sampleRadius;
      const maxZ = baseZ + sampleRadius;
      // Strict zero-x-ray navigation sampling: flood-fill (6-neighbor BFS)
      // from the player's body cells through non-opaque space only. Exposed
      // opaque boundary surfaces (walls, floors, ceilings) are recorded once
      // and never penetrated, so behind-wall rock, ores, and disconnected
      // caves are never read or written into spatial memory.
      const visited = new Set<string>();
      const queue: Array<{
        readonly x: number;
        readonly y: number;
        readonly z: number;
        readonly forceExpand: boolean;
      }> = [];
      const enqueue = (
        x: number,
        y: number,
        z: number,
        forceExpand: boolean
      ): void => {
        if (
          x < minX ||
          x > maxX ||
          y < minY ||
          y > maxY ||
          z < minZ ||
          z > maxZ
        ) {
          return;
        }
        const key = `${x},${y},${z}`;
        if (visited.has(key)) return;
        visited.add(key);
        queue.push({ x, y, z, forceExpand });
      };
      // Always seed the player's feet and head cells with forceExpand=true so
      // direct physical contact neighbors around the body are observed even
      // when standing inside a partial or synthetic block.
      enqueue(baseX, feetY, baseZ, true);
      enqueue(baseX, feetY + 1, baseZ, true);
      const NEIGHBORS: ReadonlyArray<readonly [number, number, number]> = [
        [1, 0, 0],
        [-1, 0, 0],
        [0, 0, 1],
        [0, 0, -1],
        [0, -1, 0],
        [0, 1, 0],
      ];
      let added = 0;
      let head = 0;
      while (head < queue.length) {
        const current = queue[head++]!;
        const key = `${current.x},${current.y},${current.z}`;
        let blockName: string | null = null;
        if (sampled.has(key)) {
          blockName = sampled.get(key) ?? null;
        } else {
          if (
            added >= MAX_NAVIGATION_SAMPLES ||
            observations.length >= MAX_OBSERVATIONS
          ) {
            break;
          }
          const cell = Object.freeze({
            x: current.x,
            y: current.y,
            z: current.z,
          });
          const obs = nearbyBlockObservation(
            `world.nav_block.${key}`,
            bot,
            cell,
            observedAt
          );
          observations.push(obs);
          if (obs.status === "observed" && obs.value?.type === "string") {
            // A reported name establishes passability even without block-state properties.
            blockName = obs.value.value;
          } else if (
            obs.status === "observed" &&
            obs.value?.type === "json" &&
            obs.value.schemaId === "minecraft.block_state.v1" &&
            isRecord(obs.value.value) &&
            typeof obs.value.value.name === "string"
          ) {
            blockName = obs.value.value.name;
          }
          sampled.set(key, blockName);
          added += 1;
        }
        const canExpand =
          current.forceExpand ||
          (blockName !== null && !isOpaqueOcclusionBlock(blockName));
        if (!canExpand) continue;
        for (const [nx, ny, nz] of NEIGHBORS) {
          enqueue(current.x + nx, current.y + ny, current.z + nz, false);
        }
      }
    }
    if (input.options?.verifiedViewCells !== undefined) {
      const seenVerified = new Set<string>();
      for (const cell of input.options.verifiedViewCells) {
        const key = `${cell.x},${cell.y},${cell.z}`;
        if (seenVerified.has(key)) continue;
        if (observations.length >= MAX_OBSERVATIONS) break;
        observations.push(
          nearbyBlockObservation(
            `world.verified_view_block.${key}`,
            bot,
            cell,
            observedAt,
            "current_view",
            "bot.blockAt.dda"
          )
        );
        seenVerified.add(key);
        sampled.set(key, null);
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
      sampled.set(key, null);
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

  const truncated = inventory.truncated || samples.length > observedEntities;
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
    ...entityTrackingCheck(input),
    ...(shotTarget === undefined ? {} : { shotTarget: Object.freeze(shotTarget), heldCrossbow: heldCrossbowOf(bot.heldItem) }),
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
