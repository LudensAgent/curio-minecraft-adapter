/**
 * Authoritative Minecraft 1.20.1 event schemas, factual domain notes, and
 * read-only equipment summary formatter for the isolated `reflex__design` IR
 * compiler subagent.
 *
 * Supplies objective event contracts and live equipment facts only; never
 * encodes mandatory gameplay strategies or reflex rules.
 */

import type {
  ReflexDesignDomainSpec,
  ReflexEventSchemaDeclaration,
} from "@ludensagent/composition/adapter-module";

import type { MinecraftObservationSnapshot } from "../perception/snapshot.ts";

const VEC3_SCHEMA = {
  type: "object",
  fields: {
    x: { type: "number" },
    y: { type: "number" },
    z: { type: "number" },
  },
  optional: [],
} as const;

const INT_BLOCK_POS_SCHEMA = {
  type: "object",
  fields: {
    x: { type: "number", integer: true },
    y: { type: "number", integer: true },
    z: { type: "number", integer: true },
  },
  optional: [],
} as const;

const ENTITY_PATH_BARRIER_SCHEMA = {
  type: "object",
  fields: {
    block: { type: "string" },
    label: { type: "string" },
    position: INT_BLOCK_POS_SCHEMA,
    open: { type: "boolean" },
  },
  optional: ["open"],
} as const;

const MINECRAFT_REFLEX_EVENT_SCHEMA_LIST: readonly ReflexEventSchemaDeclaration[] = [
  {
    eventType: "entity.approached",
    description:
      "A visually unoccluded nearby entity approached within tracking radius. Always check payload.entityType (e.g. \"hostile\") when targeting hostiles.",
    payloadSchema: {
      type: "object",
      fields: {
        entityId: { type: "string" },
        entityName: { type: "string" },
        entityType: { type: "string" },
        distance: { type: "number" },
        position: VEC3_SCHEMA,
        aggressive: { type: "boolean" },
        barrier: ENTITY_PATH_BARRIER_SCHEMA,
      },
      optional: ["entityName", "entityType", "aggressive", "barrier"],
    },
  },
  {
    eventType: "entity.fuse",
    description:
      "A creeper ignited visibly (source=\"visual\") or audibly (source=\"sound\"). entityId/position/distance may be absent on sound-only triggers.",
    payloadSchema: {
      type: "object",
      fields: {
        source: { type: "string", enum: ["visual", "sound"] },
        entityId: { type: "string" },
        entityName: { type: "string" },
        position: VEC3_SCHEMA,
        distance: { type: "number" },
      },
      optional: ["entityId", "entityName", "position", "distance"],
    },
  },
  {
    eventType: "player.hurt",
    description:
      "The player took damage. Includes current health, optional attacker entityId/sourceName, damageType/cause, and incoming direction.",
    payloadSchema: {
      type: "object",
      fields: {
        health: { type: "number" },
        sourceEntityId: { type: "string" },
        entityId: { type: "string" },
        sourceName: { type: "string" },
        damageType: { type: "string" },
        cause: { type: "string" },
        directSourceName: { type: "string" },
        incomingDirection: { type: "string" },
        incomingVerticalDelta: { type: "number" },
        sourceDistance: { type: "number" },
      },
      optional: [
        "health",
        "sourceEntityId",
        "entityId",
        "sourceName",
        "damageType",
        "cause",
        "directSourceName",
        "incomingDirection",
        "incomingVerticalDelta",
        "sourceDistance",
      ],
    },
  },
  {
    eventType: "player.health_changed",
    description:
      "Player health, food, or oxygen changed. Compare health/previousHealth or oxygen/previousOxygen to distinguish drops from recovery.",
    payloadSchema: {
      type: "object",
      fields: {
        health: { type: "number" },
        food: { type: "number" },
        previousHealth: { type: "number" },
        previousFood: { type: "number" },
        oxygen: { type: "number" },
        previousOxygen: { type: "number" },
        damageType: { type: "string" },
        cause: { type: "string" },
        sourceName: { type: "string" },
        sourceEntityId: { type: "string" },
      },
      optional: [
        "health",
        "food",
        "previousHealth",
        "previousFood",
        "oxygen",
        "previousOxygen",
        "damageType",
        "cause",
        "sourceName",
        "sourceEntityId",
      ],
    },
  },
  {
    eventType: "world.hazard_exposed",
    description:
      "Breaking or updating a solid block within 5m freshly exposed an adjacent visible lava or water block (never fires on passive static lakes).",
    payloadSchema: {
      type: "object",
      fields: {
        blockName: { type: "string", enum: ["lava", "water"] },
        isSource: { type: "boolean" },
        position: INT_BLOCK_POS_SCHEMA,
        breachPosition: INT_BLOCK_POS_SCHEMA,
        dy: { type: "number", integer: true },
        canFlowTowardPlayer: { type: "boolean" },
        adjacentSameFluidCount: { type: "number", integer: true },
        distance: { type: "number" },
      },
      optional: [],
    },
  },
  {
    eventType: "world.explosion",
    description: "An explosion occurred within 48 blocks.",
    payloadSchema: {
      type: "object",
      fields: {
        position: VEC3_SCHEMA,
        distance: { type: "number" },
        radius: { type: "number" },
        affectedBlockCount: { type: "number", integer: true },
      },
      optional: ["distance", "radius"],
    },
  },
  {
    eventType: "player.equipment_broken",
    description: "An equipped armor piece or held/off-hand item broke.",
    payloadSchema: {
      type: "object",
      fields: {
        slot: {
          type: "string",
          enum: ["helmet", "chestplate", "leggings", "boots", "main_hand", "off_hand"],
        },
        itemName: { type: "string" },
        maxDurability: { type: "number", integer: true },
        lastObservedRemainingDurability: { type: "number", integer: true },
      },
      optional: ["maxDurability", "lastObservedRemainingDurability"],
    },
  },
];

const MINECRAFT_REFLEX_EVENT_SCHEMAS: readonly ReflexEventSchemaDeclaration[] =
  Object.freeze(MINECRAFT_REFLEX_EVENT_SCHEMA_LIST);

const MINECRAFT_REFLEX_DOMAIN_NOTES = [
  "Minecraft 1.20.1 event and capability facts:",
  "- entity.approached fires for hostile, passive, and player entities; filter payload.entityType == \"hostile\" when targeting hostiles. Hostile entities emit on entry within 10m and again when crossing inward past 8m, 5.5m, and 3.5m (otherwise throttled by a 15s / 2m-closer cooldown). When payload.barrier is present, a direct physical obstacle (wall, door, fence, glass pane) currently separates the player from the entity (use {field:\"payload.barrier\", op:\"exists\", value:false} to match unobstructed entities only).",
  "- entity.fuse fires when a creeper ignites (in Minecraft 1.20.1, ignition typically begins within ~3 blocks and detonates after ~1.5s / 30 ticks unless the creeper dies or the player separates beyond ~7 blocks — faster than multi-second reasoning turns). On sound-only triggers entityId/position/distance may be absent.",
  "- world.hazard_exposed fires ONLY when a solid block breaks/updates to air and reveals an adjacent visible lava or water block (never for passive static lakes). isSource is true only when Mineflayer block property level === 0 (false when flowing or unknown). canFlowTowardPlayer is true only when position.y >= breachPosition.y and breachPosition.y >= floor(feet.y) - 1 (false for deep below-feet pits). adjacentSameFluidCount counts visually observed same-fluid blocks across the 4 horizontal and 1 upper neighbors of position; >= 2 indicates a multi-block pool where plugging breachPosition seals the opening, whereas 0 indicates an isolated pocket where plugging position extinguishes the source directly.",
  "- Optional inventorySlot parameters (e.g. on item.equip or entity.engage.tool) resolve an unambiguous carried stack by item name dynamically when omitted; hardcoding a slot index fails if inventory slots shift or items are consumed.",
  "- Defensive blocking skills (e.g. projectile.deflect / combat.shield_block) require a shield in current inventory or off-hand and facing the incoming threat direction while blocking.",
  "- Block placement skills (e.g. block.place) require a solid placeable block in current inventory.",
].join("\n");

/**
 * Formats a concise, read-only factual summary of the player's current status,
 * equipped hands, and carried inventory counts from a live snapshot. Returns
 * `undefined` when offline or when no self observations are present.
 */
export function formatEquipmentSummaryFromSnapshot(
  snapshot: MinecraftObservationSnapshot
): string | undefined {
  if (snapshot.onlineState !== "online") return undefined;
  let statusSummary: string | undefined;
  let heldSummary: string | undefined;
  const itemCounts = new Map<string, number>();

  for (const obs of snapshot.observations) {
    if (obs.status !== "observed" || obs.value === undefined) continue;
    if (obs.key === "self.status_summary" && obs.value.type === "string") {
      statusSummary = obs.value.value;
    } else if (obs.key === "self.held_item_summary" && obs.value.type === "string") {
      heldSummary = obs.value.value;
    } else if (
      obs.value.type === "json" &&
      obs.value.schemaId === "minecraft.inventory_slot.v1" &&
      obs.key !== "self.held_item" &&
      typeof obs.value.value === "object" &&
      obs.value.value !== null
    ) {
      const rec = obs.value.value as { readonly name?: unknown; readonly count?: unknown };
      if (
        typeof rec.name === "string" &&
        rec.name.length > 0 &&
        typeof rec.count === "number" &&
        Number.isFinite(rec.count) &&
        rec.count > 0
      ) {
        itemCounts.set(rec.name, (itemCounts.get(rec.name) ?? 0) + rec.count);
      }
    }
  }

  const lines: string[] = [];
  if (statusSummary !== undefined) lines.push(`Status: ${statusSummary}`);
  if (heldSummary !== undefined) lines.push(`Hands: ${heldSummary}`);
  if (itemCounts.size > 0) {
    const sorted = [...itemCounts.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(0, 32)
      .map(([name, count]) => `${name}x${count}`);
    const suffix = itemCounts.size > 32 ? ` (+${itemCounts.size - 32} more)` : "";
    lines.push(`Carried items: ${sorted.join(", ")}${suffix}`);
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/**
 * Static Minecraft reflex domain specification (event schemas + factual notes).
 * `createMinecraftAdapterModule` attaches the live `readEquipmentSummary` seam.
 */
export const MINECRAFT_REFLEX_DOMAIN_SPEC: ReflexDesignDomainSpec = Object.freeze({
  eventSchemas: MINECRAFT_REFLEX_EVENT_SCHEMAS,
  domainNotes: MINECRAFT_REFLEX_DOMAIN_NOTES,
});
