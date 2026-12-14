/**
 * Minecraft facts as a Core `GameEventSource`.
 *
 * The owner records facts from its current connection only. This module owns
 * the source identity, source epoch string, per-epoch sequence and listener
 * lifecycle. It is not an EventBus, does not choose a Session, does not decide
 * wakeups, and never replays history.
 *
 * The normalizer is bound to a trusted Session id by the composition layer.
 * `environmentBindingId` is never stamped here; trusted composition injects it
 * when it wraps the normalizer.
 */

import type {
  EventHandling,
  EventUrgency,
  GameEventNormalizer,
  GameEventSource,
  GameEventSourceCapabilities,
  GameSignal,
} from "@ludensagent/core/events";

import type { MinecraftEntityPathBarrier } from "../perception/blocks.ts";
import type { MinecraftBlockPosition, MinecraftVec3 } from "../perception/snapshot.ts";

export const MINECRAFT_EVENT_TYPES = Object.freeze([
  "connection.spawned",
  "connection.ended",
  "connection.kicked",
  "connection.dimension_changed",
  "entity.spawned",
  "entity.removed",
  "entity.approached",
  "entity.fuse",
  "world.explosion",
  "world.hazard_exposed",
  "player.health_changed",
  "player.hurt",
  "player.equipment_broken",
  "player.death",
  "player.respawned",
  "chat.message",
] as const);

export type MinecraftEventType = (typeof MINECRAFT_EVENT_TYPES)[number];

const EQUIPMENT_SLOTS = ["helmet", "chestplate", "leggings", "boots", "main_hand", "off_hand"] as const;
export type MinecraftEquipmentSlot = (typeof EQUIPMENT_SLOTS)[number];

export const MAX_CHAT_CHARS = 512;
export const MAX_REASON_CHARS = 512;
export const MAX_EXPLOSION_BLOCKS = 64;
export const MAX_EXPLOSION_DESTROYED_BLOCKS = 128;

export interface MinecraftEntityFact {
  readonly entityId: string;
  readonly name: string | null;
  readonly type: string | null;
  readonly username?: string | null;
  readonly position: MinecraftVec3 | null;
  readonly distance: number | null;
}

export type DamageDirection = "N" | "NE" | "E" | "SE" | "S" | "SW" | "W" | "NW";

export type DamageDirectionSource =
  | "attacker_entity"
  | "projectile_trajectory"
  | "damage_position"
  | "hurt_animation_yaw";

const DAMAGE_DIRECTIONS: ReadonlySet<string> = new Set([
  "N",
  "NE",
  "E",
  "SE",
  "S",
  "SW",
  "W",
  "NW",
]);

const DAMAGE_DIRECTION_SOURCES: ReadonlySet<string> = new Set([
  "attacker_entity",
  "projectile_trajectory",
  "damage_position",
  "hurt_animation_yaw",
]);

function isNullableDamageDirection(value: unknown): boolean {
  return value === null || (typeof value === "string" && DAMAGE_DIRECTIONS.has(value));
}

function isNullableDamageDirectionSource(value: unknown): boolean {
  return value === null || (typeof value === "string" && DAMAGE_DIRECTION_SOURCES.has(value));
}

function isNullableNonNegativeFinite(value: unknown): boolean {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

export function isDurability(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export type MinecraftEventFacts =
  | {
      readonly type: "connection.spawned";
      readonly username: string | null;
      readonly dimension: string;
      readonly gameVersion: string | null;
    }
  | { readonly type: "connection.ended"; readonly reason: string | null }
  | { readonly type: "connection.kicked"; readonly reason: string }
  | {
      readonly type: "connection.dimension_changed";
      readonly from: string;
      readonly to: string;
    }
  | { readonly type: "entity.spawned"; readonly entity: MinecraftEntityFact }
  | { readonly type: "entity.removed"; readonly entity: MinecraftEntityFact }
  | {
      readonly type: "entity.approached";
      readonly entity: MinecraftEntityFact;
      readonly entityId: string;
      readonly entityName: string | null;
      readonly entityType: string | null;
      readonly distance: number;
      readonly position: MinecraftVec3;
      readonly barrier?: MinecraftEntityPathBarrier;
      readonly aggressive?: boolean;
    }
  | {
      readonly type: "entity.fuse";
      readonly source: "visual" | "sound";
      readonly entityId: string | null;
      readonly entityName: string | null;
      readonly position: MinecraftVec3 | null;
      readonly distance: number | null;
    }
  | {
      readonly type: "world.explosion";
      readonly position: MinecraftVec3;
      readonly distance: number | null;
      readonly radius: number | null;
      readonly affectedBlockCount: number;
      /** Up to 64 integer block coordinates reported by the packet. */
      readonly affectedBlocks?: readonly MinecraftBlockPosition[];
      /** Pre-explosion solid block coordinates cleared by the blast when observed. */
      readonly destroyedBlocks?: readonly MinecraftBlockPosition[];
    }
  | {
      readonly type: "world.hazard_exposed";
      readonly blockName: "lava" | "water";
      readonly isSource: boolean;
      readonly position: MinecraftBlockPosition;
      readonly breachPosition: MinecraftBlockPosition;
      readonly dy: number;
      readonly canFlowTowardPlayer: boolean;
      readonly adjacentSameFluidCount: number;
      readonly distance: number;
    }
  | {
      readonly type: "player.health_changed";
      readonly health: number | null;
      readonly food: number | null;
      readonly previousHealth: number | null;
      readonly previousFood: number | null;
      readonly oxygen?: number | null;
      readonly previousOxygen?: number | null;
      readonly damageType?: string | null;
      readonly damageSourceName?: string | null;
      readonly damageSourceEntityId?: string | null;
      readonly directSourceName?: string | null;
      readonly incomingDirection?: DamageDirection | null;
      readonly incomingVerticalDelta?: number | null;
      readonly sourceDistance?: number | null;
      readonly directionSource?: DamageDirectionSource | null;
    }
  | {
      readonly type: "player.hurt";
      readonly health: number | null;
      readonly sourceEntityId: string | null;
      readonly sourceName: string | null;
      readonly damageType?: string | null;
      readonly directSourceName?: string | null;
      readonly sourcePosition?: MinecraftVec3 | null;
      readonly incomingDirection?: DamageDirection | null;
      readonly incomingVerticalDelta?: number | null;
      readonly sourceDistance?: number | null;
      readonly directionSource?: DamageDirectionSource | null;
    }
  | {
      readonly type: "player.equipment_broken";
      readonly slot: MinecraftEquipmentSlot;
      readonly itemName: string;
      readonly maxDurability: number | null;
      readonly lastObservedRemainingDurability: number | null;
      readonly enchants?: readonly string[];
    }
  | {
      readonly type: "player.death";
      readonly position?: string;
      readonly lastHurtSource?: string;
      readonly light?: string;
      readonly oxygen?: number;
      readonly food?: number;
      readonly preDeathInventory?: string;
    }
  | { readonly type: "player.respawned"; readonly dimension: string }
  | {
      readonly type: "chat.message";
      readonly username: string | null;
      readonly text: string;
    };

export interface MinecraftRawEvent {
  readonly sourceId: string;
  readonly sourceEpoch: string;
  readonly sourceEventId: string;
  readonly sequence: number;
  readonly receivedAt: number;
  readonly facts: MinecraftEventFacts;
}

export interface MinecraftEventSourceOptions {
  readonly sourceId: string;
  /** Stable per-owner incarnation token; keeps identities distinct across owners. */
  readonly sourceInstanceId: string;
  /** Current owner-local source epoch; read on every emit and capability read. */
  readonly readEpoch: () => number;
  readonly now: () => number;
  readonly onListenerError?: (error: unknown, raw: unknown) => void;
}

/** Read-only source view exposed to composition and Sessions. */
export interface MinecraftEventSourceView extends GameEventSource {
  readonly capabilities: GameEventSourceCapabilities;
  isShutdown(): boolean;
}

/** Owner-only source; `record` and `shutdown` never leave the package. */
export interface MinecraftEventSource extends MinecraftEventSourceView {
  /** Records one current-connection fact; ignored after shutdown. */
  record(facts: MinecraftEventFacts): void;
  /** Stops new events and releases all listeners. Idempotent. */
  shutdown(): void;
}

export interface MinecraftEventNormalizerOptions {
  readonly sourceId: string;
  readonly gameId: string;
  /** Trusted composition-supplied Session id; never read from the raw event. */
  readonly sessionId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function bounded(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function isMinecraftEventType(value: unknown): value is MinecraftEventType {
  return (
    typeof value === "string" &&
    (MINECRAFT_EVENT_TYPES as readonly string[]).includes(value)
  );
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isNullableFinite(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function isFiniteVec3(value: unknown): value is MinecraftVec3 {
  const position = recordOf(value);
  return (
    position !== null &&
    typeof position.x === "number" &&
    Number.isFinite(position.x) &&
    typeof position.y === "number" &&
    Number.isFinite(position.y) &&
    typeof position.z === "number" &&
    Number.isFinite(position.z)
  );
}

function isEntityFact(value: unknown): value is MinecraftEntityFact {
  if (!isRecord(value) || typeof value.entityId !== "string") return false;
  if (!isNullableString(value.name) || !isNullableString(value.type)) return false;
  if (value.username !== undefined && !isNullableString(value.username)) return false;
  if (!isNullableFinite(value.distance)) return false;
  if (value.position === null) return true;
  return isFiniteVec3(value.position);
}

function isEntityPathBarrier(value: unknown): value is MinecraftEntityPathBarrier {
  if (!isRecord(value) || typeof value.block !== "string" || typeof value.label !== "string") return false;
  const { position, open } = value;
  return (
    isFiniteVec3(position) &&
    Number.isInteger(position.x) &&
    Number.isInteger(position.y) &&
    Number.isInteger(position.z) &&
    (open === undefined || typeof open === "boolean")
  );
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function isEventFacts(value: unknown): value is MinecraftEventFacts {
  if (!isRecord(value) || !isMinecraftEventType(value.type)) return false;
  switch (value.type) {
    case "connection.spawned":
      return (
        isNullableString(value.username) &&
        typeof value.dimension === "string" &&
        isNullableString(value.gameVersion)
      );
    case "connection.ended":
      return isNullableString(value.reason);
    case "connection.kicked":
      return typeof value.reason === "string";
    case "connection.dimension_changed":
      return typeof value.from === "string" && typeof value.to === "string";
    case "entity.spawned":
    case "entity.removed":
      return isEntityFact(value.entity);
    case "entity.approached":
      return (
        isEntityFact(value.entity) &&
        typeof value.entityId === "string" &&
        isNullableString(value.entityName) &&
        isNullableString(value.entityType) &&
        typeof value.distance === "number" &&
        Number.isFinite(value.distance) &&
        value.distance >= 0 &&
        isFiniteVec3(value.position) &&
        (value.barrier === undefined || isEntityPathBarrier(value.barrier)) &&
        (value.aggressive === undefined || typeof value.aggressive === "boolean")
      );
    case "entity.fuse":
      return (
        (value.source === "visual" || value.source === "sound") &&
        isNullableString(value.entityId) &&
        isNullableString(value.entityName) &&
        (value.position === null || isFiniteVec3(value.position)) &&
        isNullableFinite(value.distance)
      );
    case "world.explosion":
      return (
        isFiniteVec3(value.position) &&
        isNullableFinite(value.distance) &&
        (value.distance === null || value.distance >= 0) &&
        isNullableFinite(value.radius) &&
        (value.radius === null || value.radius >= 0) &&
        typeof value.affectedBlockCount === "number" &&
        Number.isSafeInteger(value.affectedBlockCount) &&
        value.affectedBlockCount >= 0 &&
        (value.affectedBlocks === undefined ||
          (Array.isArray(value.affectedBlocks) &&
            value.affectedBlocks.length <= MAX_EXPLOSION_BLOCKS &&
            value.affectedBlocks.length <= value.affectedBlockCount &&
            value.affectedBlocks.every((block: unknown) =>
              isFiniteVec3(block) &&
              Number.isSafeInteger(block.x) &&
              Number.isSafeInteger(block.y) &&
              Number.isSafeInteger(block.z)
            ))) &&
        (value.destroyedBlocks === undefined ||
          (Array.isArray(value.destroyedBlocks) &&
            value.destroyedBlocks.length <= MAX_EXPLOSION_DESTROYED_BLOCKS &&
            value.destroyedBlocks.length <= value.affectedBlockCount &&
            value.destroyedBlocks.every((block: unknown) =>
              isFiniteVec3(block) &&
              Number.isSafeInteger(block.x) &&
              Number.isSafeInteger(block.y) &&
              Number.isSafeInteger(block.z)
            )))
      );
    case "world.hazard_exposed":
      return (
        (value.blockName === "lava" || value.blockName === "water") &&
        typeof value.isSource === "boolean" &&
        isFiniteVec3(value.position) &&
        Number.isSafeInteger(value.position.x) &&
        Number.isSafeInteger(value.position.y) &&
        Number.isSafeInteger(value.position.z) &&
        isFiniteVec3(value.breachPosition) &&
        Number.isSafeInteger(value.breachPosition.x) &&
        Number.isSafeInteger(value.breachPosition.y) &&
        Number.isSafeInteger(value.breachPosition.z) &&
        typeof value.dy === "number" &&
        Number.isSafeInteger(value.dy) &&
        typeof value.canFlowTowardPlayer === "boolean" &&
        typeof value.adjacentSameFluidCount === "number" &&
        Number.isSafeInteger(value.adjacentSameFluidCount) &&
        value.adjacentSameFluidCount >= 0 &&
        value.adjacentSameFluidCount <= 6 &&
        typeof value.distance === "number" &&
        Number.isFinite(value.distance) &&
        value.distance >= 0
      );
    case "player.health_changed":
      return (
        isNullableFinite(value.health) &&
        isNullableFinite(value.food) &&
        isNullableFinite(value.previousHealth) &&
        isNullableFinite(value.previousFood) &&
        (value.oxygen === undefined || isNullableFinite(value.oxygen)) &&
        (value.previousOxygen === undefined || isNullableFinite(value.previousOxygen)) &&
        (value.damageType === undefined || isNullableString(value.damageType)) &&
        (value.damageSourceName === undefined || isNullableString(value.damageSourceName)) &&
        (value.damageSourceEntityId === undefined || isNullableString(value.damageSourceEntityId)) &&
        (value.directSourceName === undefined || isNullableString(value.directSourceName)) &&
        (value.incomingDirection === undefined || isNullableDamageDirection(value.incomingDirection)) &&
        (value.incomingVerticalDelta === undefined || isNullableFinite(value.incomingVerticalDelta)) &&
        (value.sourceDistance === undefined || isNullableNonNegativeFinite(value.sourceDistance)) &&
        (value.directionSource === undefined || isNullableDamageDirectionSource(value.directionSource))
      );
    case "player.hurt":
      return (
        isNullableFinite(value.health) &&
        isNullableString(value.sourceEntityId) &&
        isNullableString(value.sourceName) &&
        (value.damageType === undefined || isNullableString(value.damageType)) &&
        (value.directSourceName === undefined || isNullableString(value.directSourceName)) &&
        (value.sourcePosition === undefined ||
          value.sourcePosition === null ||
          isFiniteVec3(value.sourcePosition)) &&
        (value.incomingDirection === undefined || isNullableDamageDirection(value.incomingDirection)) &&
        (value.incomingVerticalDelta === undefined || isNullableFinite(value.incomingVerticalDelta)) &&
        (value.sourceDistance === undefined || isNullableNonNegativeFinite(value.sourceDistance)) &&
        (value.directionSource === undefined || isNullableDamageDirectionSource(value.directionSource))
      );
    case "player.equipment_broken": {
      const { slot, itemName, maxDurability, lastObservedRemainingDurability: remaining, enchants } = value;
      return (
        typeof slot === "string" && (EQUIPMENT_SLOTS as readonly string[]).includes(slot) &&
        isNonEmptyString(itemName) &&
        (maxDurability === null || (isDurability(maxDurability) && maxDurability > 0)) &&
        (remaining === null || (isDurability(remaining) && (maxDurability === null || remaining <= maxDurability))) &&
        (enchants === undefined || (Array.isArray(enchants) && enchants.every(isNonEmptyString)))
      );
    }
    case "player.death":
      return (
        (value.position === undefined || isNonEmptyString(value.position)) &&
        (value.lastHurtSource === undefined ||
          isNonEmptyString(value.lastHurtSource)) &&
        (value.oxygen === undefined ||
          (typeof value.oxygen === "number" && Number.isFinite(value.oxygen))) &&
        (value.food === undefined ||
          (typeof value.food === "number" && Number.isFinite(value.food))) &&
        (value.preDeathInventory === undefined ||
          isNonEmptyString(value.preDeathInventory))
      );
    case "player.respawned":
      return typeof value.dimension === "string";
    case "chat.message":
      return isNullableString(value.username) && typeof value.text === "string";
  }
}

/** Shared structural guard for a raw event from one trusted source. */
export function isMinecraftRawEvent(
  value: unknown,
  sourceId: string
): value is MinecraftRawEvent {
  if (!isRecord(value)) return false;
  if (value.sourceId !== sourceId) return false;
  if (!isNonEmptyString(value.sourceEpoch)) return false;
  if (!isNonEmptyString(value.sourceEventId)) return false;
  if (
    typeof value.sequence !== "number" ||
    !Number.isInteger(value.sequence) ||
    value.sequence < 1
  ) {
    return false;
  }
  if (typeof value.receivedAt !== "number" || !Number.isFinite(value.receivedAt)) {
    return false;
  }
  return isEventFacts(value.facts);
}

function entityLabel(entity: MinecraftEntityFact): string {
  const base = entity.name ?? entity.type ?? `entity ${entity.entityId}`;
  return typeof entity.username === "string" && entity.username.length > 0
    ? `${base} (${entity.username})`
    : base;
}

const EVENT_URGENCY: Readonly<Record<MinecraftEventType, EventUrgency>> = Object.freeze({
  "connection.spawned": "low",
  "connection.ended": "high",
  "connection.kicked": "high",
  "connection.dimension_changed": "normal",
  "entity.spawned": "low",
  "entity.removed": "low",
  "entity.approached": "high",
  "entity.fuse": "high",
  "world.explosion": "normal",
  "world.hazard_exposed": "normal",
  "player.health_changed": "normal",
  "player.hurt": "high",
  "player.equipment_broken": "normal",
  "player.death": "high",
  "player.respawned": "low",
  "chat.message": "normal",
});

const MINOR_ENVIRONMENTAL_CHIP_DAMAGE_TYPES = new Set([
  "fall",
  "sweet_berry_bush",
  "cactus",
  "stalagmite",
  "fly_into_wall",
]);

function isMinorEnvironmentalChip(
  damageType: string | null | undefined,
  health: number | null
): boolean {
  return (
    health !== null &&
    Number.isFinite(health) &&
    health >= 15 &&
    damageType != null &&
    MINOR_ENVIRONMENTAL_CHIP_DAMAGE_TYPES.has(damageType.replace(/^minecraft:/, ""))
  );
}

function isMinorFireTick(
  damageType: string | null | undefined,
  health: number | null
): boolean {
  return (
    health !== null &&
    Number.isFinite(health) &&
    health >= 12 &&
    damageType != null &&
    damageType.replace(/^minecraft:/, "") === "on_fire"
  );
}

function isHealthDecrease(
  facts: Extract<MinecraftEventFacts, { readonly type: "player.health_changed" }>
): boolean {
  return (
    facts.health !== null &&
    facts.previousHealth !== null &&
    facts.health < facts.previousHealth
  );
}

function isHealthIncrease(
  facts: Extract<MinecraftEventFacts, { readonly type: "player.health_changed" }>
): boolean {
  return (
    facts.health !== null &&
    facts.previousHealth !== null &&
    facts.health > facts.previousHealth
  );
}

function isFoodChange(
  facts: Extract<MinecraftEventFacts, { readonly type: "player.health_changed" }>
): boolean {
  return (
    facts.food !== null &&
    facts.previousFood !== null &&
    facts.food !== facts.previousFood
  );
}

function isLowOxygenDrop(
  facts: Extract<MinecraftEventFacts, { readonly type: "player.health_changed" }>
): boolean {
  return (
    typeof facts.oxygen === "number" &&
    Number.isFinite(facts.oxygen) &&
    facts.oxygen <= 10 &&
    (facts.previousOxygen === undefined ||
      facts.previousOxygen === null ||
      facts.oxygen < facts.previousOxygen)
  );
}

const CLOSE_MELEE_HOSTILE_URGENT_DISTANCE = 8;

const RANGED_OR_EXPLOSIVE_HOSTILES: ReadonlySet<string> = new Set([
  "blaze",
  "bogged",
  "breeze",
  "creeper",
  "drowned",
  "elder_guardian",
  "evoker",
  "ghast",
  "guardian",
  "illusioner",
  "piglin",
  "pillager",
  "shulker",
  "skeleton",
  "stray",
  "witch",
  "wither",
]);

const MOB_FLAGS_METADATA_INDEX = 15;
const MOB_FLAG_AGGRESSIVE = 0x04;

/**
 * Reads Minecraft's Mob flags byte (`metadata[15]`, bit `0x04` = aggressive).
 * Returns `undefined` when metadata is absent or non-numeric so callers do not
 * confuse unobserved metadata with an explicit non-aggressive observation.
 */
export function isAggressiveMobMetadata(entity: unknown): boolean | undefined {
  if (!isRecord(entity) || !Array.isArray(entity.metadata)) {
    return undefined;
  }
  const raw = entity.metadata[MOB_FLAGS_METADATA_INDEX];
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return undefined;
  }
  return (raw & MOB_FLAG_AGGRESSIVE) !== 0;
}

function urgencyOf(facts: MinecraftEventFacts): EventUrgency {
  if (facts.type === "entity.approached") {
    if (facts.barrier != null) {
      // A direct physical barrier (wall, door, fence, glass pane) separates the
      // player and entity; keep the observation without triggering fast_wakeup jitter.
      return "normal";
    }
    if (facts.entityType === "hostile") {
      const mobName = facts.entityName?.replace(/^minecraft:/, "") ?? null;
      if (mobName === "zombified_piglin" && facts.aggressive !== true) {
        // Zombified piglins are neutral until provoked; keep the observation
        // at normal/passive urgency unless aggressive metadata is observed.
        return "normal";
      }
      if (mobName !== null && RANGED_OR_EXPLOSIVE_HOSTILES.has(mobName)) {
        return "high";
      }
      return facts.distance <= CLOSE_MELEE_HOSTILE_URGENT_DISTANCE ? "high" : "normal";
    }
    return facts.entityType === "player" ? "normal" : "low";
  }
  if (facts.type === "player.hurt") {
    if (
      facts.sourceEntityId == null &&
      facts.sourceName == null &&
      facts.directSourceName == null &&
      (isMinorEnvironmentalChip(facts.damageType, facts.health) ||
        isMinorFireTick(facts.damageType, facts.health))
    ) {
      return "normal";
    }
  }
  if (facts.type === "player.health_changed") {
    const { health, previousHealth, food, previousFood, oxygen } = facts;
    if (health !== null && previousHealth !== null && health !== previousHealth) {
      if (health > previousHealth) return isLowOxygenDrop(facts) ? "high" : "low";
      if ((oxygen != null && oxygen <= 6) || health <= 6) {
        return "high";
      }
      // player.hurt already carries high urgency for direct hits and lethal hazards;
      // keep routine health_changed decreases above critical health at normal urgency
      // to avoid duplicate high-urgency wakeups on every damage or burn tick.
      return "normal";
    }
    if (isLowOxygenDrop(facts)) return "high";
    if (food !== null && previousFood !== null && food !== previousFood) {
      if (food < previousFood && food <= 6) return "high";
      if (previousFood >= 18 && food < 18) return "normal";
      return "low";
    }
  }
  if (facts.type === "world.explosion" && facts.distance !== null && facts.distance <= 16) {
    return "high";
  }
  if (facts.type === "world.hazard_exposed") {
    return facts.blockName === "lava" && facts.canFlowTowardPlayer ? "high" : "normal";
  }
  return EVENT_URGENCY[facts.type];
}

function coalesceKeyOf(facts: MinecraftEventFacts): string | undefined {
  if (facts.type === "player.equipment_broken") return `${facts.type}:${facts.slot}:${facts.itemName}`;
  if (facts.type === "player.hurt") return "player.hurt";
  if (facts.type === "entity.approached") return `entity.approached:${facts.entityId}`;
  if (facts.type === "entity.fuse") {
    return `entity.fuse:${facts.entityId ?? "sound"}`;
  }
  if (facts.type === "world.hazard_exposed") {
    return `world.hazard_exposed:${facts.blockName}:${facts.position.x},${facts.position.y},${facts.position.z}`;
  }
  if (facts.type === "player.health_changed") {
    if (isHealthDecrease(facts)) return "player.health_decreased";
    if (isLowOxygenDrop(facts)) return "player.oxygen_low";
    if (isHealthIncrease(facts)) return "player.health_increased";
    if (isFoodChange(facts)) return "player.food_changed";
  }
  return undefined;
}

const ENVIRONMENTAL_DAMAGE_TYPES = new Set([
  "bad_respawn_point",
  "cactus",
  "cramming",
  "drown",
  "dry_out",
  "fall",
  "falling_anvil",
  "falling_block",
  "falling_stalactite",
  "fly_into_wall",
  "freeze",
  "hot_floor",
  "in_fire",
  "in_wall",
  "lava",
  "on_fire",
  "out_of_world",
  "outside_border",
  "stalagmite",
  "starve",
  "sweet_berry_bush",
]);

function formatIncomingDirection(direction?: {
  readonly incomingDirection?: DamageDirection | null;
  readonly incomingVerticalDelta?: number | null;
  readonly sourceDistance?: number | null;
}): string | null {
  const compass = direction?.incomingDirection;
  if (typeof compass !== "string" || compass.length === 0) return null;
  const details: string[] = [];
  const dy = direction?.incomingVerticalDelta;
  if (typeof dy === "number" && Number.isFinite(dy) && Math.round(dy) !== 0) {
    const rounded = Math.round(dy);
    details.push(`${rounded > 0 ? "+" : ""}${rounded}y`);
  }
  const dist = direction?.sourceDistance;
  if (typeof dist === "number" && Number.isFinite(dist) && dist >= 0) {
    details.push(`~${dist.toFixed(1)}m`);
  }
  return details.length > 0 ? `from ${compass} (${details.join(", ")})` : `from ${compass}`;
}

function formatDamageAttribution(
  damageType: string | null | undefined,
  sourceName: string | null | undefined,
  sourceEntityId: string | null | undefined,
  directSourceName: string | null | undefined,
  direction?: {
    readonly incomingDirection?: DamageDirection | null;
    readonly incomingVerticalDelta?: number | null;
    readonly sourceDistance?: number | null;
  }
): string | null {
  const normalizedType =
    typeof damageType === "string" && damageType.length > 0
      ? damageType.replace(/^minecraft:/, "")
      : null;
  const attackerLabel =
    sourceName != null && sourceEntityId != null
      ? `${sourceName} (id=${sourceEntityId})`
      : sourceName != null
        ? sourceName
        : sourceEntityId != null
          ? `entity id=${sourceEntityId}`
          : null;
  const directSuffix =
    typeof directSourceName === "string" &&
    directSourceName.length > 0 &&
    directSourceName !== sourceName
      ? ` via ${directSourceName}`
      : "";
  const dirText = formatIncomingDirection(direction);
  const dirSuffix = dirText === null ? "" : ` ${dirText}`;
  if (attackerLabel !== null) {
    const typeTag = normalizedType === null ? "" : ` [cause=${normalizedType}]`;
    return `by ${attackerLabel}${directSuffix}${dirSuffix}${typeTag}`;
  }
  if (directSuffix.length > 0) {
    const typeTag = normalizedType === null ? "" : ` [cause=${normalizedType}]`;
    return `${directSuffix.trim()}${dirSuffix}${typeTag}`;
  }
  if (normalizedType !== null) {
    if (ENVIRONMENTAL_DAMAGE_TYPES.has(normalizedType)) {
      return `by ${normalizedType} (environmental, no attacker)`;
    }
    const dirPrefix = dirText === null ? "" : `${dirText} `;
    return `${dirPrefix}[cause=${normalizedType}, no attributed attacker entity]`;
  }
  return dirText;
}

function summaryOf(facts: MinecraftEventFacts): string {
  switch (facts.type) {
    case "connection.spawned": {
      const who = facts.username === null ? "player" : `player ${facts.username}`;
      return `${who} spawned in ${facts.dimension}`;
    }
    case "connection.ended":
      return facts.reason === null
        ? "connection ended"
        : `connection ended: ${bounded(facts.reason, MAX_REASON_CHARS)}`;
    case "connection.kicked":
      return `connection kicked: ${bounded(facts.reason, MAX_REASON_CHARS)}`;
    case "connection.dimension_changed":
      return `dimension changed from ${facts.from} to ${facts.to}`;
    case "entity.spawned": {
      const distance =
        facts.entity.distance === null
          ? ""
          : ` ${facts.entity.distance.toFixed(1)} blocks away`;
      return `${entityLabel(facts.entity)} appeared${distance}`;
    }
    case "entity.removed":
      return `${entityLabel(facts.entity)} is no longer tracked by the client`;
    case "entity.approached": {
      const summary = `${entityLabel(facts.entity)} (id=${facts.entityId}) approached within ${facts.distance.toFixed(1)} blocks`;
      const { barrier } = facts;
      if (barrier === undefined) return summary;
      const { x, y, z } = barrier.position;
      return `${summary} (behind ${barrier.label} at ${x},${y},${z})`;
    }
    case "entity.fuse": {
      const who =
        facts.entityName !== null && facts.entityId !== null
          ? `${facts.entityName} (id=${facts.entityId})`
          : facts.entityName !== null
            ? facts.entityName
            : facts.entityId !== null
              ? `entity id=${facts.entityId}`
              : "creeper";
      const distance =
        facts.distance === null
          ? ""
          : ` at ${facts.distance.toFixed(1)} blocks`;
      const origin =
        facts.source === "visual"
          ? "visible fuse ignition"
          : "audible entity.creeper.primed sound";
      return `${who} ignited (${origin}${distance})`;
    }
    case "world.explosion": {
      const { x, y, z } = facts.position;
      const distance =
        facts.distance === null ? "" : ` (${facts.distance.toFixed(1)} blocks away)`;
      return `explosion at (${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)})${distance} affected ${facts.affectedBlockCount} block(s)`;
    }
    case "world.hazard_exposed": {
      const { position: pos, breachPosition: breach } = facts;
      const form = facts.isSource ? "source" : "flowing";
      return `newly exposed ${facts.blockName} ${form} at (${pos.x},${pos.y},${pos.z}) via breach (${breach.x},${breach.y},${breach.z}) (dy=${facts.dy}, dist=${facts.distance.toFixed(1)}m, canFlowTowardPlayer=${facts.canFlowTowardPlayer}, adjacentSameFluidCount=${facts.adjacentSameFluidCount})`;
    }
    case "player.health_changed": {
      if (
        facts.health !== null &&
        facts.previousHealth !== null &&
        facts.health !== facts.previousHealth
      ) {
        const qualifiers: string[] = [];
        if (facts.health < facts.previousHealth) {
          const attribution = formatDamageAttribution(
            facts.damageType,
            facts.damageSourceName,
            facts.damageSourceEntityId,
            facts.directSourceName,
            facts
          );
          if (attribution !== null) qualifiers.push(attribution);
        }
        if (typeof facts.oxygen === "number" && facts.oxygen <= 10) {
          qualifiers.push(`oxygen ${facts.oxygen}/20`);
        }
        const suffix = qualifiers.length === 0 ? "" : ` (${qualifiers.join("; ")})`;
        return `player health changed from ${facts.previousHealth} to ${facts.health}${suffix}`;
      }
      if (isLowOxygenDrop(facts)) {
        return facts.previousOxygen !== undefined && facts.previousOxygen !== null
          ? `player oxygen dropped from ${facts.previousOxygen} to ${facts.oxygen}/20`
          : `player oxygen is low (${facts.oxygen}/20)`;
      }
      if (
        facts.food !== null &&
        facts.previousFood !== null &&
        facts.food !== facts.previousFood
      ) {
        return `player food changed from ${facts.previousFood} to ${facts.food}`;
      }
      if (facts.health !== null) {
        return `player health is ${facts.health}`;
      }
      if (facts.food !== null) {
        return `player food is ${facts.food}`;
      }
      return "player health update had no reported values";
    }
    case "player.hurt": {
      const attribution = formatDamageAttribution(
        facts.damageType,
        facts.sourceName,
        facts.sourceEntityId,
        facts.directSourceName,
        facts
      );
      const cause = attribution === null ? "" : ` ${attribution}`;
      const health =
        facts.health === null ? "" : `; health is ${facts.health}`;
      return `player was hurt${cause}${health}`;
    }
    case "player.equipment_broken": {
      const details: string[] = [];
      if (facts.maxDurability !== null) details.push(`max durability ${facts.maxDurability}`);
      if (facts.lastObservedRemainingDurability !== null) {
        details.push(`last observed remaining durability ${facts.lastObservedRemainingDurability}`);
      }
      if (facts.enchants?.length) details.push(`enchanted with ${facts.enchants.join(", ")}`);
      const suffix = details.length ? ` (${details.join(", ")})` : "";
      return `equipped ${facts.itemName} in ${facts.slot} slot broke${suffix}`;
    }
    case "player.death": {
      const details: string[] = [];
      if (facts.position !== undefined) details.push(`at ${facts.position}`);
      if (facts.lastHurtSource !== undefined) {
        details.push(`last_hurt_by=${facts.lastHurtSource}`);
      }
      if (facts.light !== undefined) details.push(facts.light);
      if (facts.oxygen !== undefined) details.push(`oxygen=${facts.oxygen}/20`);
      if (facts.food !== undefined) details.push(`food=${facts.food}/20`);
      if (facts.preDeathInventory !== undefined) {
        details.push(`pre_death_inventory=[${facts.preDeathInventory}]`);
      }
      const suffix = details.length === 0 ? "" : ` [${details.join("; ")}]`;
      return `player died${suffix} (automatic respawn is disabled; manual respawn is available via player.respawn)`;
    }
    case "player.respawned":
      return `server respawned player in ${facts.dimension}`;
    case "chat.message": {
      const who = facts.username === null ? "unknown" : facts.username;
      return `chat from ${who}: ${bounded(facts.text, MAX_CHAT_CHARS)}`;
    }
  }
}

function payloadOf(facts: MinecraftEventFacts): unknown {
  if (facts.type === "player.hurt") {
    return { ...facts, cause: facts.damageType ?? null, entityId: facts.sourceEntityId };
  }
  if (facts.type === "player.health_changed") {
    return {
      ...facts,
      ...(facts.damageType !== undefined ? { cause: facts.damageType } : {}),
      ...(facts.damageSourceName !== undefined ? { sourceName: facts.damageSourceName } : {}),
      ...(facts.damageSourceEntityId !== undefined
        ? { sourceEntityId: facts.damageSourceEntityId, entityId: facts.damageSourceEntityId }
        : {}),
    };
  }
  if (facts.type === "chat.message") {
    return { ...facts, text: bounded(facts.text, MAX_CHAT_CHARS) };
  }
  if (facts.type === "connection.ended") {
    return {
      ...facts,
      ...(facts.reason === null
        ? {}
        : { reason: bounded(facts.reason, MAX_REASON_CHARS) }),
    };
  }
  if (facts.type === "connection.kicked") {
    return { ...facts, reason: bounded(facts.reason, MAX_REASON_CHARS) };
  }
  return facts;
}

function epochString(
  sourceId: string,
  sourceInstanceId: string,
  epoch: number
): string {
  return `${sourceId}:${sourceInstanceId}:epoch:${epoch}`;
}

/**
 * Creates the stable owner event source. The source object and its
 * capabilities object keep their identity for the owner lifetime; the
 * `sourceEpoch` getter reflects epoch handovers in place, as Core requires.
 */
export function createMinecraftEventSource(
  options: MinecraftEventSourceOptions
): MinecraftEventSource {
  if (!isNonEmptyString(options.sourceId)) {
    throw new TypeError("sourceId must be a non-empty string");
  }
  if (!isNonEmptyString(options.sourceInstanceId)) {
    throw new TypeError("sourceInstanceId must be a non-empty string");
  }
  const listeners = new Set<(raw: unknown) => void | Promise<void>>();
  let closed = false;
  let sequenceEpoch: number | null = null;
  let sequence = 0;

  const capabilities: GameEventSourceCapabilities = Object.freeze({
    supportsReplay: false,
    get sourceEpoch(): string {
      return epochString(options.sourceId, options.sourceInstanceId, options.readEpoch());
    },
  });

  function report(error: unknown, raw: unknown): void {
    try {
      options.onListenerError?.(error, raw);
    } catch {
      // A diagnostic observer must not break the source.
    }
  }

  function record(facts: MinecraftEventFacts): void {
    if (closed) return;
    const epoch = options.readEpoch();
    if (sequenceEpoch !== epoch) {
      sequenceEpoch = epoch;
      sequence = 0;
    }
    sequence += 1;
    const raw: MinecraftRawEvent = {
      sourceId: options.sourceId,
      sourceEpoch: epochString(options.sourceId, options.sourceInstanceId, epoch),
      sourceEventId: `${options.sourceId}:${options.sourceInstanceId}:${epoch}:${sequence}`,
      sequence,
      receivedAt: options.now(),
      facts,
    };
    for (const listener of [...listeners]) {
      if (closed) return;
      if (!listeners.has(listener)) continue;
      try {
        const result = listener(raw);
        if (result && typeof result.then === "function") {
          void result.then(undefined, (error: unknown) => report(error, raw));
        }
      } catch (error) {
        report(error, raw);
      }
    }
  }

  return {
    id: options.sourceId,
    capabilities,

    async subscribe(listener) {
      if (typeof listener !== "function") {
        throw new TypeError("event listener must be a function");
      }
      if (closed) return () => undefined;
      const entry = listener as (raw: unknown) => void | Promise<void>;
      listeners.add(entry);
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        listeners.delete(entry);
      };
    },

    record,

    shutdown() {
      closed = true;
      listeners.clear();
    },

    isShutdown() {
      return closed;
    },
  };
}

/**
 * Wraps the owner source in a read-only view. Composition and Sessions can
 * subscribe, read capabilities and observe shutdown, but cannot record facts
 * or stop delivery on a live owner.
 */
export function createMinecraftEventSourceView(
  source: MinecraftEventSource
): MinecraftEventSourceView {
  return Object.freeze({
    id: source.id,
    capabilities: source.capabilities,
    subscribe: (listener: (raw: unknown) => void | Promise<void>) =>
      source.subscribe(listener),
    isShutdown: () => source.isShutdown(),
  });
}

/**
 * Creates a normalizer bound to the trusted Session chosen by composition.
 * Every signal is a factual report; `payload` is diagnostic only.
 */
export function createMinecraftEventNormalizer(
  options: MinecraftEventNormalizerOptions
): GameEventNormalizer {
  if (!isNonEmptyString(options.sessionId)) {
    throw new TypeError("sessionId must be a non-empty string");
  }
  if (!isNonEmptyString(options.sourceId)) {
    throw new TypeError("sourceId must be a non-empty string");
  }
  if (!isNonEmptyString(options.gameId)) {
    throw new TypeError("gameId must be a non-empty string");
  }

  return {
    normalize(raw: unknown): GameSignal | null {
      if (!isMinecraftRawEvent(raw, options.sourceId)) return null;
      const facts = raw.facts;
      const urgency = urgencyOf(facts);
      const handlingHint: EventHandling =
        urgency === "high" ? "fast_wakeup" : "passive";
      const coalesceKey = coalesceKeyOf(facts);
      const signal: GameSignal = {
        id: raw.sourceEventId,
        sessionId: options.sessionId,
        gameId: options.gameId,
        source: raw.sourceId,
        category: facts.type.slice(0, facts.type.indexOf(".")),
        type: facts.type,
        urgency,
        summary: summaryOf(facts),
        timestamp: raw.receivedAt,
        payload: payloadOf(facts),
        sourceEpoch: raw.sourceEpoch,
        sourceEventId: raw.sourceEventId,
        sequence: raw.sequence,
        handlingHint,
        ...(coalesceKey === undefined ? {} : { coalesceKey }),
        evidence: {
          source: "game_event",
          observedAt: raw.receivedAt,
        },
      };
      return signal;
    },
  };
}

/**
 * Converts one SDK entity into bounded event facts. Position and distance are
 * reported only when the SDK supplied them; no visibility claim is made.
 */
export function minecraftEntityFact(
  entity: unknown,
  selfPosition: MinecraftVec3 | null
): MinecraftEntityFact | null {
  if (!isRecord(entity)) return null;
  const id = finiteNumberOrNull(entity.id);
  if (id === null || !Number.isInteger(id)) return null;
  const rawPosition = entity.position;
  const position =
    isRecord(rawPosition) &&
    typeof rawPosition.x === "number" &&
    Number.isFinite(rawPosition.x) &&
    typeof rawPosition.y === "number" &&
    Number.isFinite(rawPosition.y) &&
    typeof rawPosition.z === "number" &&
    Number.isFinite(rawPosition.z)
      ? { x: rawPosition.x, y: rawPosition.y, z: rawPosition.z }
      : null;
  const distance =
    position !== null && selfPosition !== null
      ? Math.sqrt(
          (position.x - selfPosition.x) ** 2 +
          (position.y - selfPosition.y) ** 2 +
          (position.z - selfPosition.z) ** 2
        )
      : null;
  const usernameRaw = stringOrNull(entity.username);
  const username =
    usernameRaw === null
      ? null
      : Array.from(
          usernameRaw
            .replace(/\u00a7.|\u00a7/gu, "")
            .replace(/[\t\n\v\f\r]+/g, " ")
            .replace(/[\u0000-\u001f\u007f]/g, "")
            .replace(/\s+/g, " ")
            .trim()
        )
          .slice(0, 48)
          .join("")
          .trim();
  return {
    entityId: String(id),
    name: stringOrNull(entity.name),
    type: stringOrNull(entity.type),
    ...(username !== null && username.length > 0 ? { username } : {}),
    position,
    distance,
  };
}
