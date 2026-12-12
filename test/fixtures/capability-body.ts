/**
 * Controlled B10 capability body.
 *
 * It models one measured body, one block map, one inventory and one entity
 * list, and returns B05-shaped receipts. It is a state-machine seam only:
 * motion, collision and flight here are exact and instantaneous, so it can
 * never serve as real Minecraft physics evidence (E4).
 */

import type { MinecraftActionResult, MinecraftControlKeys } from "../../src/actions/types.ts";
import type { MinecraftBlockReadResult, MinecraftBlockReadFact } from "../../src/perception/blocks.ts";
import type {
  MinecraftBlockPosition,
  MinecraftObservation,
  MinecraftObservationSnapshot,
} from "../../src/perception/snapshot.ts";
import type { MinecraftCapabilityBody } from "../../src/capabilities/types.ts";
import type { MinecraftTravelRequest, MinecraftTravelResult } from "../../src/navigation/types.ts";

export const CAPABILITY_NOW = 1_700_000_000_000;
export const CAPABILITY_WORLD = "ludens:world";
export const CAPABILITY_OWNER = "owner-1";
export const CAPABILITY_EPOCH = 3;

export interface CapabilityEntityOption {
  readonly id: number;
  name: string;
  readonly type: string;
  position: { x: number; y: number; z: number };
  readonly height?: number;
  readonly width?: number;
  item?: { name: string; count: number } | null;
}

export interface CapabilityBodyOptions {
  readonly position?: { x: number; y: number; z: number };
  readonly yaw?: number;
  readonly onGround?: boolean;
  readonly health?: number;
  readonly oxygen?: number | null;
  readonly inWater?: boolean;
  readonly inLava?: boolean;
  readonly alive?: boolean;
  readonly elytraFlying?: boolean;
  readonly vehicle?: {
    entityId: number;
    name: string;
    type: string;
    position?: { x: number; y: number; z: number } | null;
    velocity?: { x: number; y: number; z: number } | null;
  } | null;
  readonly heldItem?: { name: string; count: number } | null;
  /** When true the held-item observation is omitted (unknown hand). */
  readonly heldItemUnknown?: boolean;
  /** When false the inventory listing is reported unknown. */
  readonly inventoryKnown?: boolean;
  readonly slots?: readonly { slot: number; name: string; count: number }[];
  readonly onCapture?: (captureSeq: number, state: CapabilityBodyState) => void;
  readonly blockAt?: (x: number, y: number, z: number) => string | null;
  readonly entities?: readonly CapabilityEntityOption[];
  readonly cursorEntityId?: number | null;
  readonly dimension?: string;
  readonly worldIdentity?: string;
  readonly press?: (
    keys: MinecraftControlKeys,
    durationMs: number,
    body: CapabilityBodyState
  ) => void;
  readonly mine?: (
    position: MinecraftBlockPosition,
    body: CapabilityBodyState
  ) => "completed" | "partial" | "unknown" | "cancelled" | "rejected";
  readonly place?: (
    position: MinecraftBlockPosition,
    item: string,
    body: CapabilityBodyState
  ) => "completed" | "partial" | "unknown";
  readonly use?: (item: string, body: CapabilityBodyState) => "completed" | "partial" | "unknown" | "cancelled";
  readonly pressOutcome?: "completed" | "cancelled" | "unknown";
  /** Delay one press so cancellation can interleave with the control loop. */
  readonly pressDelayMs?: number;
  readonly lookOutcome?: "completed" | "cancelled" | "unknown";
  /** Delay one look so a capability budget can expire while awaiting it. */
  readonly lookDelayMs?: number;
  /** Runs after a successful look; used to interleave an environment change. */
  readonly afterLook?: (state: CapabilityBodyState) => void;
  readonly holdOutcome?: "completed" | "cancelled" | "unknown" | "rejected";
  readonly vehicleUnknown?: boolean;
  /** The vehicle observation becomes unknown from this capture onwards. */
  readonly vehicleUnknownAt?: number;
  /** Omit the self position/eye samples to model an unreadable body. */
  readonly positionUnknown?: boolean;
  /** Omit the self position sample only at this capture sequence number. */
  readonly positionUnknownAt?: number;
  /** Report the torso slot as unreadable. */
  readonly torsoUnknown?: boolean;
  /** The full inventory becomes unreadable from this capture onwards. */
  readonly inventoryUnknownAt?: number;
  /** When false, activateItem leaves the stack unchanged. */
  readonly useConsumes?: boolean;
  /** Per-use consumption plan; overrides useConsumes for each index. */
  readonly useConsumePlan?: readonly boolean[];
  /** Throw from captureSnapshot after this many successful captures. */
  readonly captureThrowsAfter?: number;
  readonly interact?: (
    entityId: number,
    body: CapabilityBodyState
  ) => "completed" | "blocked" | "unknown" | "cancelled";
  readonly travel?: (
    request: MinecraftTravelRequest,
    body: CapabilityBodyState
  ) => MinecraftTravelResult;
}

export interface CapabilityBodyState {
  position: { x: number; y: number; z: number };
  yaw: number;
  pitch: number;
  onGround: boolean;
  health: number;
  oxygen: number | null;
  inWater: boolean;
  elytraFlying: boolean;
  vehicle: {
    entityId: number;
    name: string;
    type: string;
    position?: { x: number; y: number; z: number } | null;
    velocity?: { x: number; y: number; z: number } | null;
  } | null;
  heldItem: { name: string; count: number } | null;
  dimension: string;
  worldIdentity: string;
  epoch: number;
  blocks: Map<string, string | null>;
}

export interface CapabilityBody extends MinecraftCapabilityBody {
  readonly calls: string[];
  readonly travelRequests: MinecraftTravelRequest[];
  readonly state: CapabilityBodyState;
  setPosition(position: { x: number; y: number; z: number }): void;
  setDimension(dimension: string, epoch: number): void;
  setBlock(position: MinecraftBlockPosition, block: string | null): void;
  addItem(name: string, count: number, slot?: number): void;
  removeEntity(entityId: number): void;
  setVehicle(vehicle: {
    entityId: number;
    name: string;
    type: string;
    position?: { x: number; y: number; z: number } | null;
    velocity?: { x: number; y: number; z: number } | null;
  } | null): void;
  setEntityName(entityId: number, name: string): void;
  setEntityPosition(entityId: number, position: { x: number; y: number; z: number }): void;
  setOxygen(oxygen: number | null): void;
  setHealth(health: number): void;
  setInWater(inWater: boolean): void;
  setElytraFlying(flying: boolean): void;
}

const SLOT_COUNT = 46;

function keyOf(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function observation(
  key: string,
  propertyName: string,
  value: MinecraftObservation["value"],
  origin: MinecraftObservation["origin"] = "local_sensor",
  subject: MinecraftObservation["subject"] = { kind: "self" }
): MinecraftObservation {
  return Object.freeze({
    key,
    subject,
    property: { namespace: "minecraft" as const, name: propertyName },
    status: "observed",
    value,
    origin,
    observedAt: CAPABILITY_NOW,
    method: "fixture",
    evidenceRef: key,
  });
}

function receipt(
  actionId: string,
  actionType: MinecraftActionResult["actionType"],
  status: MinecraftActionResult["status"],
  options: {
    readonly stopReason?: string | null;
    readonly effectsKnown?: boolean;
    readonly resourceChanges?: MinecraftActionResult["resourceChanges"];
    readonly observed?: unknown;
    readonly target?: Record<string, unknown> | null;
  } = {}
): MinecraftActionResult {
  const confirmed = status === "completed";
  return Object.freeze({
    actionId,
    actionType,
    status,
    acceptedAt: CAPABILITY_NOW,
    startedAt: CAPABILITY_NOW,
    returnedAt: CAPABILITY_NOW,
    sourceEpoch: CAPABILITY_EPOCH,
    environmentRevision: `capability-env:${CAPABILITY_EPOCH}:overworld`,
    worldIdentity: CAPABILITY_WORLD,
    worldGeneration: "generation-1",
    ownerId: CAPABILITY_OWNER,
    dimension: "overworld",
    target: options.target ?? {},
    inputs: {},
    sdkOutcome: status === "unknown" ? "unknown" : "returned",
    observedOutcome: confirmed ? "confirmed" : status === "unknown" ? "unknown" : "not_observed",
    stopReason: options.stopReason ?? null,
    expectedEffects: [],
    observedEffects:
      options.observed === undefined
        ? []
        : Object.freeze([
            Object.freeze({
              kind: "fixture.effect",
              target: "fixture",
              observed: options.observed,
              source: "readback" as const,
              observedAt: CAPABILITY_NOW,
            }),
          ]),
    effectsKnown: options.effectsKnown ?? status !== "unknown",
    attribution: confirmed ? "exact_target_effect" : "not_observed",
    beforeCaptureId: null,
    afterCaptureId: null,
    sourceEventIds: [],
    eventSequences: [],
    evidenceRefs: [],
    resourceChanges: Object.freeze([...(options.resourceChanges ?? [])]),
    controlState: null,
    diagnostics: [],
    summary: `${actionType} ${status}`,
  });
}

export function createCapabilityBody(options: CapabilityBodyOptions = {}): CapabilityBody {
  const position = {
    x: options.position?.x ?? 0.5,
    y: options.position?.y ?? 64,
    z: options.position?.z ?? 0.5,
  };
  const blocks = new Map<string, string | null>();
  const blockAt =
    options.blockAt ??
    ((x: number, y: number, z: number) => {
      void x;
      void z;
      return y <= 63 ? "stone" : "air";
    });
  const slots = new Map<number, { name: string; count: number }>();
  for (const slot of options.slots ?? []) {
    slots.set(slot.slot, { name: slot.name, count: slot.count });
  }
  const entities: CapabilityEntityOption[] = (options.entities ?? []).map((entity) => ({
    ...entity,
    position: { ...entity.position },
  }));
  const calls: string[] = [];
  const travelRequests: MinecraftTravelRequest[] = [];
  let captureSeq = 0;
  let actionSeq = 0;
  let cursorEntityId = options.cursorEntityId ?? null;

  const state: CapabilityBodyState = {
    position,
    yaw: options.yaw ?? 0,
    pitch: 0,
    onGround: options.onGround ?? true,
    health: options.health ?? 20,
    oxygen: options.oxygen === undefined ? 20 : options.oxygen,
    inWater: options.inWater ?? false,
    elytraFlying: options.elytraFlying ?? false,
    vehicle: options.vehicle ?? null,
    heldItem: options.heldItem ?? null,
    dimension: options.dimension ?? "overworld",
    worldIdentity: options.worldIdentity ?? CAPABILITY_WORLD,
    epoch: CAPABILITY_EPOCH,
    blocks,
  };

  function blockNameAt(x: number, y: number, z: number): string | null {
    const key = keyOf(x, y, z);
    if (blocks.has(key)) {
      const stored = blocks.get(key);
      return stored === undefined ? null : stored;
    }
    return blockAt(x, y, z);
  }

  function captureSnapshot(): MinecraftObservationSnapshot {
    captureSeq += 1;
    if (options.captureThrowsAfter !== undefined && captureSeq > options.captureThrowsAfter) {
      throw new Error("capture failed");
    }
    options.onCapture?.(captureSeq, state);
    const observations: MinecraftObservation[] = [];
    const eye = { x: state.position.x, y: state.position.y + 1.62, z: state.position.z };
    if (options.positionUnknown !== true && options.positionUnknownAt !== captureSeq) {
      observations.push(
        observation("self.position", "self.position", {
          type: "json",
          schemaId: "minecraft.vec3.v1",
          value: { ...state.position },
        })
      );
      observations.push(
        observation("self.eye_position", "self.eye_position", {
          type: "json",
          schemaId: "minecraft.vec3.v1",
          value: eye,
        })
      );
    }
    observations.push(
      observation("self.yaw", "self.yaw", { type: "number", value: state.yaw, unit: "radian" })
    );
    observations.push(
      observation("self.pitch", "self.pitch", { type: "number", value: state.pitch, unit: "radian" })
    );
    observations.push(
      observation("self.on_ground", "self.on_ground", { type: "boolean", value: state.onGround })
    );
    observations.push(
      observation("self.health", "self.health", { type: "number", value: state.health }, "reported")
    );
    observations.push(
      state.oxygen === null
        ? Object.freeze({
            key: "self.oxygen",
            subject: { kind: "self" as const },
            property: { namespace: "minecraft" as const, name: "self.oxygen" },
            status: "unknown" as const,
            origin: "reported" as const,
            observedAt: CAPABILITY_NOW,
            method: "fixture",
            evidenceRef: "self.oxygen",
          })
        : observation(
            "self.oxygen",
            "self.oxygen",
            { type: "number", value: state.oxygen },
            "reported"
          )
    );
    observations.push(
      observation("self.in_water", "self.in_water", { type: "boolean", value: state.inWater })
    );
    observations.push(
      observation("self.in_lava", "self.in_lava", {
        type: "boolean",
        value: options.inLava ?? false,
      })
    );
    observations.push(
      observation("self.alive", "self.alive", {
        type: "boolean",
        value: options.alive ?? true,
      })
    );
    observations.push(
      observation("self.elytra_flying", "self.elytra_flying", {
        type: "boolean",
        value: state.elytraFlying,
      })
    );
    if (
      options.vehicleUnknown === true ||
      (options.vehicleUnknownAt !== undefined && captureSeq >= options.vehicleUnknownAt)
    ) {
      observations.push(
        Object.freeze({
          key: "self.vehicle",
          subject: { kind: "self" as const },
          property: { namespace: "minecraft" as const, name: "self.vehicle" },
          status: "unknown" as const,
          origin: "local_sensor" as const,
          observedAt: CAPABILITY_NOW,
          method: "fixture",
          evidenceRef: "self.vehicle",
        })
      );
    } else {
      observations.push(
        observation("self.vehicle", "self.vehicle", {
          type: "json",
          schemaId: "minecraft.entity_ref.v1",
          value:
            state.vehicle === null
              ? null
              : {
                  entityId: String(state.vehicle.entityId),
                  name: state.vehicle.name,
                  type: state.vehicle.type,
                  position: state.vehicle.position ?? null,
                  velocity: state.vehicle.velocity ?? null,
                },
        })
      );
    }
    observations.push(
      options.heldItemUnknown === true
        ? Object.freeze({
            key: "self.held_item",
            subject: { kind: "self" as const },
            property: { namespace: "minecraft" as const, name: "self.held_item" },
            status: "unknown" as const,
            origin: "local_sensor" as const,
            observedAt: CAPABILITY_NOW,
            method: "fixture",
            evidenceRef: "self.held_item",
          })
        : observation("self.held_item", "self.held_item", {
            type: "json",
            schemaId: "minecraft.inventory_slot.v1",
            value:
              state.heldItem === null
                ? null
                : { name: state.heldItem.name, count: state.heldItem.count },
          })
    );
    const inventoryAvailable =
      options.inventoryKnown !== false &&
      !(options.inventoryUnknownAt !== undefined && captureSeq >= options.inventoryUnknownAt);
    if (!inventoryAvailable) {
      // Armor slots remain individually readable even when the full slot
      // listing is unavailable; this is how a torso-only read stays known.
      for (const [slot, item] of slots) {
        if (slot > 8) continue;
        observations.push(
          observation(
            `inventory.slot.${slot}`,
            `inventory.slot.${slot}`,
            {
              type: "json",
              schemaId: "minecraft.inventory_slot.v1",
              value: { name: item.name, count: item.count },
            },
            "reported"
          )
        );
      }
      observations.push(
        Object.freeze({
          key: "inventory.slots",
          subject: { kind: "self" as const },
          property: { namespace: "minecraft" as const, name: "inventory.slots" },
          status: "unknown" as const,
          origin: "reported" as const,
          observedAt: CAPABILITY_NOW,
          method: "fixture",
          evidenceRef: "inventory.slots",
        })
      );
    } else {
      let empty = 0;
      for (let slot = 0; slot < SLOT_COUNT; slot += 1) {
        const item = slots.get(slot);
        if (item === undefined) {
          empty += 1;
          continue;
        }
        if (options.torsoUnknown === true && slot === 6) {
          observations.push(
            Object.freeze({
              key: `inventory.slot.${slot}`,
              subject: { kind: "self" as const },
              property: { namespace: "minecraft" as const, name: `inventory.slot.${slot}` },
              status: "unknown" as const,
              origin: "reported" as const,
              observedAt: CAPABILITY_NOW,
              method: "fixture",
              evidenceRef: `inventory.slot.${slot}`,
            })
          );
          continue;
        }
        observations.push(
          observation(
            `inventory.slot.${slot}`,
            `inventory.slot.${slot}`,
            {
              type: "json",
              schemaId: "minecraft.inventory_slot.v1",
              value: { name: item.name, count: item.count },
            },
            "reported"
          )
        );
      }
      observations.push(
        observation(
          "inventory.empty_slots",
          "inventory.empty_slots",
          { type: "number", value: empty },
          "reported"
        )
      );
    }
    for (const entity of entities) {
      const distance = Math.hypot(
        entity.position.x - state.position.x,
        entity.position.y - state.position.y,
        entity.position.z - state.position.z
      );
      const subject = { kind: "entity" as const, entityId: String(entity.id) };
      observations.push(
        observation(`entity.${entity.id}.type`, "entity.type", {
          type: "string",
          value: entity.type,
        }, "local_sensor", subject)
      );
      observations.push(
        observation(`entity.${entity.id}.name`, "entity.name", {
          type: "string",
          value: entity.name,
        }, "local_sensor", subject)
      );
      observations.push(
        observation(`entity.${entity.id}.position`, "entity.position", {
          type: "json",
          schemaId: "minecraft.vec3.v1",
          value: { ...entity.position },
        }, "local_sensor", subject)
      );
      observations.push(
        observation(`entity.${entity.id}.distance`, "entity.distance", {
          type: "number",
          value: distance,
          unit: "block",
        }, "local_sensor", subject)
      );
      if (entity.height !== undefined) {
        observations.push(
          observation(`entity.${entity.id}.height`, "entity.height", {
            type: "number",
            value: entity.height,
            unit: "block",
          }, "local_sensor", subject)
        );
      }
      if (entity.width !== undefined) {
        observations.push(
          observation(`entity.${entity.id}.width`, "entity.width", {
            type: "number",
            value: entity.width,
            unit: "block",
          }, "local_sensor", subject)
        );
      }
      if (entity.item !== undefined && entity.item !== null) {
        observations.push(
          observation(`entity.${entity.id}.item`, "entity.item", {
            type: "json",
            schemaId: "minecraft.inventory_slot.v1",
            value: { ...entity.item },
          }, "local_sensor", subject)
        );
      }
    }
    const cursor = entities.find((entity) => entity.id === cursorEntityId);
    observations.push(
      cursor === undefined
        ? observation("view.target_entity", "view.target_entity", {
            type: "enum",
            value: "none",
            namespace: "minecraft",
          }, "current_view", { kind: "world" })
        : observation("view.target_entity", "view.target_entity", {
            type: "json",
            schemaId: "minecraft.entity_hit.v1",
            value: {
              entityId: String(cursor.id),
              name: cursor.name,
              position: { ...cursor.position },
            },
          }, "current_view", { kind: "world" })
    );
    const support = blockNameAt(
      Math.floor(state.position.x),
      Math.floor(state.position.y - 0.05),
      Math.floor(state.position.z)
    );
    const bodyCell = blockNameAt(
      Math.floor(state.position.x),
      Math.floor(state.position.y + 0.5),
      Math.floor(state.position.z)
    );
    observations.push(
      support === null
        ? Object.freeze({
            key: "world.support_block",
            subject: { kind: "world" as const },
            property: { namespace: "minecraft" as const, name: "world.support_block" },
            status: "not_loaded" as const,
            origin: "local_sensor" as const,
            observedAt: CAPABILITY_NOW,
            method: "fixture",
            evidenceRef: "world.support_block",
          })
        : observation("world.support_block", "world.support_block", {
            type: "string",
            value: support,
          }, "local_sensor", { kind: "world" })
    );
    observations.push(
      bodyCell === null
        ? Object.freeze({
            key: "world.body_cell_block",
            subject: { kind: "world" as const },
            property: { namespace: "minecraft" as const, name: "world.body_cell_block" },
            status: "not_loaded" as const,
            origin: "local_sensor" as const,
            observedAt: CAPABILITY_NOW,
            method: "fixture",
            evidenceRef: "world.body_cell_block",
          })
        : observation("world.body_cell_block", "world.body_cell_block", {
            type: "string",
            value: bodyCell,
          }, "local_sensor", { kind: "world" })
    );
    observations.push(
      observation(
        "environment.dimension",
        "environment.dimension",
        { type: "string", value: state.dimension },
        "reported",
        { kind: "world" }
      )
    );

    return Object.freeze({
      captureId: `fixture:${captureSeq}`,
      snapshotSeq: captureSeq,
      capturedAt: CAPABILITY_NOW + captureSeq,
      sourceId: "fixture",
      sourceEpoch: state.epoch,
      environmentRevision: `capability-env:${state.epoch}:${state.dimension}`,
      worldIdentity: state.worldIdentity,
      dimension: state.dimension,
      onlineState: "online",
      scope: Object.freeze({
        radius: 16,
        maxEntities: 24,
        maxInventorySlots: SLOT_COUNT,
        observations: observations.length,
        truncated: false,
        domains: Object.freeze([]),
      }),
      completeness: "complete",
      observations: Object.freeze(observations),
    }) as MinecraftObservationSnapshot;
  }

  function readBlocks(positions: readonly MinecraftBlockPosition[]): MinecraftBlockReadResult {
    const facts: MinecraftBlockReadFact[] = positions.map((position) => {
      const block = blockNameAt(position.x, position.y, position.z);
      return Object.freeze({
        position: Object.freeze({ ...position }),
        status: block === null ? ("not_loaded" as const) : ("observed" as const),
        block,
        stateId: null,
        properties: null,
        origin: "local_sensor" as const,
        method: "bot.blockAt" as const,
        observedAt: CAPABILITY_NOW,
      });
    });
    return Object.freeze({
      onlineState: "online" as const,
      capturedAt: CAPABILITY_NOW,
      sourceEpoch: state.epoch,
      environmentRevision: `capability-env:${state.epoch}:${state.dimension}`,
      worldIdentity: CAPABILITY_WORLD,
      dimension: state.dimension,
      facts: Object.freeze(facts),
    });
  }

  function nextId(type: string): string {
    actionSeq += 1;
    return `fixture:action:${type}:${actionSeq}`;
  }

  function decItem(name: string): void {
    for (const [slot, item] of slots) {
      if (item.name !== name) continue;
      if (item.count <= 1) slots.delete(slot);
      else slots.set(slot, { name, count: item.count - 1 });
      return;
    }
  }

  const body: CapabilityBody = {
    calls,
    travelRequests,
    state,
    actions: {
      async look(request) {
        calls.push("look");
        if (request.signal?.aborted) {
          return receipt(nextId("look"), "look", "cancelled", { stopReason: "aborted" });
        }
        state.yaw = request.yaw;
        state.pitch = request.pitch;
        if (options.lookOutcome === "cancelled") {
          return receipt(nextId("look"), "look", "cancelled", { stopReason: "aborted" });
        }
        if (options.lookOutcome === "unknown") {
          return receipt(nextId("look"), "look", "unknown", { effectsKnown: false });
        }
        if (options.lookDelayMs !== undefined && options.lookDelayMs > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, options.lookDelayMs);
            request.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true }
            );
          });
        }
        options.afterLook?.(state);
        return receipt(nextId("look"), "look", "completed");
      },
      async pressKeys(request) {
        calls.push(`press:${Object.keys(request.keys).join(",")}`);
        if (request.signal?.aborted) {
          return receipt(nextId("press"), "press_keys", "cancelled", { stopReason: "aborted" });
        }
        const duration = request.durationMs;
        if (options.pressDelayMs !== undefined && options.pressDelayMs > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, options.pressDelayMs);
            request.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true }
            );
          });
          if (request.signal?.aborted) {
            return receipt(nextId("press"), "press_keys", "cancelled", {
              stopReason: "aborted",
            });
          }
        }
        if (options.press !== undefined) {
          // An explicit callback replaces the built-in motion entirely.
          options.press(request.keys, duration, state);
        } else if (request.keys.forward === true) {
          const speed = 3.5;
          state.position = {
            x: state.position.x - Math.sin(state.yaw) * speed * (duration / 1000),
            y: state.position.y,
            z: state.position.z - Math.cos(state.yaw) * speed * (duration / 1000),
          };
          if (request.keys.jump === true) {
            state.onGround = false;
            state.position = { ...state.position, y: state.position.y + 0.1 };
          }
        } else if (request.keys.jump === true) {
          state.onGround = false;
          state.position = { ...state.position, y: state.position.y + 0.1 };
        }
        if (options.pressOutcome === "cancelled") {
          return receipt(nextId("press"), "press_keys", "cancelled", {
            stopReason: "aborted",
          });
        }
        if (options.pressOutcome === "unknown") {
          return receipt(nextId("press"), "press_keys", "unknown", {
            effectsKnown: false,
          });
        }
        return receipt(nextId("press"), "press_keys", "completed");
      },
      async mineCell(request) {
        calls.push(`mine:${request.position.x},${request.position.y},${request.position.z}`);
        if (request.signal?.aborted) {
          return receipt(nextId("mine"), "mine_cell", "cancelled", { stopReason: "aborted" });
        }
        const outcome = options.mine?.(request.position, state) ?? "completed";
        if (outcome === "completed") {
          blocks.set(keyOf(request.position.x, request.position.y, request.position.z), "air");
        }
        return receipt(
          nextId("mine"),
          "mine_cell",
          outcome === "rejected" ? "rejected" : outcome,
          {
            observed: outcome === "completed" ? "air" : undefined,
            target: { position: request.position },
            ...(outcome === "cancelled" ? { stopReason: "aborted" } : {}),
            ...(outcome === "rejected" ? { stopReason: "rejected_by_rule" } : {}),
          }
        );
      },
      async placeCell(request) {
        calls.push(`place:${request.position.x},${request.position.y},${request.position.z}`);
        if (request.signal?.aborted) {
          return receipt(nextId("place"), "place_cell", "cancelled", { stopReason: "aborted" });
        }
        const outcome = options.place?.(request.position, request.item, state) ?? "completed";
        if (outcome === "completed") {
          const before = [...slots.values()].find((item) => item.name === request.item);
          blocks.set(keyOf(request.position.x, request.position.y, request.position.z), request.item);
          decItem(request.item);
          return receipt(nextId("place"), "place_cell", "completed", {
            observed: request.item,
            target: { position: request.position },
            resourceChanges: [
              {
                item: request.item,
                before: before?.count ?? null,
                after: before === undefined ? null : Math.max(0, before.count - 1),
                delta: before === undefined ? null : -1,
              },
            ],
          });
        }
        return receipt(nextId("place"), "place_cell", outcome);
      },
      async interact(request) {
        calls.push(`interact:${request.target.kind}`);
        if (request.signal?.aborted) {
          return receipt(nextId("interact"), "interact", "cancelled", { stopReason: "aborted" });
        }
        if (request.target.kind !== "entity") {
          return receipt(nextId("interact"), "interact", "completed");
        }
        const entityId = request.target.entityId;
        const outcome = options.interact?.(entityId, state) ?? "completed";
        if (outcome === "completed") {
          const entity = entities.find((entry) => entry.id === entityId);
          if (entity !== undefined && /boat|minecart|horse|strider/.test(entity.name)) {
            state.vehicle = { entityId: entity.id, name: entity.name, type: entity.type };
          }
          return receipt(nextId("interact"), "interact", "completed");
        }
        if (outcome === "unknown") {
          return receipt(nextId("interact"), "interact", "unknown", { effectsKnown: false });
        }
        if (outcome === "cancelled") {
          return receipt(nextId("interact"), "interact", "cancelled", { stopReason: "aborted" });
        }
        return receipt(nextId("interact"), "interact", "partial", {
          stopReason: "interaction_blocked",
        });
      },
      async useItem(request) {
        calls.push(`use:${request.item}`);
        if (request.signal?.aborted) {
          return receipt(nextId("use"), "use_item", "cancelled", { stopReason: "aborted" });
        }
        const count = [...slots.values()]
          .filter((item) => item.name === request.item)
          .reduce((sum, item) => sum + item.count, 0);
        const outcome = options.use?.(request.item, state) ?? "completed";
        if (count <= 0) {
          return receipt(nextId("use"), "use_item", "partial", {
            stopReason: "missing_item",
          });
        }
        if (outcome === "unknown") {
          return receipt(nextId("use"), "use_item", "unknown", { effectsKnown: false });
        }
        if (outcome === "cancelled") {
          return receipt(nextId("use"), "use_item", "cancelled", { stopReason: "aborted" });
        }
        if (outcome === "partial") {
          return receipt(nextId("use"), "use_item", "partial", {
            stopReason: "effect_unconfirmed",
          });
        }
        const before = count;
        const useIndex = calls.filter((call) => call.startsWith("use:")).length;
        const consume = options.useConsumePlan?.[useIndex - 1] ?? options.useConsumes !== false;
        if (!consume) {
          return receipt(nextId("use"), "use_item", "completed");
        }
        decItem(request.item);
        return receipt(nextId("use"), "use_item", "completed", {
          resourceChanges: [
            { item: request.item, before, after: before - 1, delta: -1 },
          ],
        });
      },
      async useItemHold(request) {
        calls.push(`hold:${request.item}:${request.durationMs}`);
        if (request.signal?.aborted) {
          return receipt(nextId("hold"), "use_item_hold", "cancelled", { stopReason: "aborted" });
        }
        const count = [...slots.values()]
          .filter((item) => item.name === request.item)
          .reduce((sum, item) => sum + item.count, 0);
        if (count <= 0) {
          return receipt(nextId("hold"), "use_item_hold", "partial", {
            stopReason: "missing_item",
          });
        }
        const outcome = options.holdOutcome ?? options.use?.(request.item, state) ?? "completed";
        if (outcome === "unknown") {
          return receipt(nextId("hold"), "use_item_hold", "unknown", { effectsKnown: false });
        }
        if (outcome === "cancelled") {
          return receipt(nextId("hold"), "use_item_hold", "cancelled", { stopReason: "aborted" });
        }
        if (outcome === "rejected") {
          return receipt(nextId("hold"), "use_item_hold", "rejected", { stopReason: "rejected" });
        }
        state.heldItem = { name: request.item, count };
        return receipt(nextId("hold"), "use_item_hold", "completed");
      },
      async hitEntity(request) {
        calls.push(`hit:${request.entityId}`);
        return receipt(nextId("hit"), "hit_entity", "completed", {
          target: { entityId: request.entityId },
        });
      },
      async equip(request) {
        calls.push(`equip:${request.item}:${request.destination}`);
        const item = [...slots.entries()].find(([, value]) => value.name === request.item);
        if (item === undefined) {
          return receipt(nextId("equip"), "equip", "partial", { stopReason: "missing_item" });
        }
        if (request.destination === "hand") state.heldItem = { ...item[1] };
        return receipt(nextId("equip"), "equip", "completed");
      },
      async dismount() {
        calls.push("dismount");
        state.vehicle = null;
        return receipt(nextId("dismount"), "dismount", "completed");
      },
    },
    captureSnapshot,
    readEnvironmentIdentity() {
      return {
        worldIdentity: state.worldIdentity,
        ownerId: CAPABILITY_OWNER,
        dimension: state.dimension,
        sourceEpoch: state.epoch,
        environmentRevision: `capability-env:${state.epoch}:${state.dimension}`,
      };
    },
    readBlocks,
    setPosition(next) {
      state.position = { ...next };
    },
    setDimension(dimension, epoch) {
      state.dimension = dimension;
      state.epoch = epoch;
    },
    setBlock(position, block) {
      blocks.set(keyOf(position.x, position.y, position.z), block);
    },
    addItem(name, count, slot) {
      const index =
        slot ??
        Array.from({ length: SLOT_COUNT }, (_, index) => index).find(
          (index) => slots.get(index) === undefined
        ) ??
        45;
      slots.set(index, { name, count });
    },
    removeEntity(entityId) {
      const index = entities.findIndex((entity) => entity.id === entityId);
      if (index >= 0) entities.splice(index, 1);
    },
    setVehicle(vehicle) {
      state.vehicle = vehicle;
    },
    setEntityName(entityId, name) {
      const entity = entities.find((entry) => entry.id === entityId);
      if (entity !== undefined) entity.name = name;
    },
    setEntityPosition(entityId, position) {
      const entity = entities.find((entry) => entry.id === entityId);
      if (entity !== undefined) entity.position = { ...position };
    },
    setOxygen(oxygen) {
      state.oxygen = oxygen;
    },
    setHealth(health) {
      state.health = health;
    },
    setInWater(inWater) {
      state.inWater = inWater;
    },
    setElytraFlying(flying) {
      state.elytraFlying = flying;
    },
  };
  return body;
}

export function stubNavigation(
  body: CapabilityBody,
  options: {
    readonly status?: MinecraftTravelResult["status"];
    readonly stopReason?: string;
    readonly moveTo?: { x: number; y: number; z: number } | null;
    readonly after?: () => void;
    readonly diagnostics?: readonly string[];
    readonly summary?: string;
  } = {}
): {
  readonly requests: MinecraftTravelRequest[];
  travelTo(request: MinecraftTravelRequest): Promise<MinecraftTravelResult>;
} {
  const requests: MinecraftTravelRequest[] = [];
  return {
    requests,
    async travelTo(request) {
      requests.push(request);
      if (options.moveTo !== null && options.moveTo !== undefined) {
        body.setPosition(options.moveTo);
      }
      options.after?.();
      const status = options.status ?? "ARRIVED";
      const stopReason = options.stopReason ?? (status === "ARRIVED" ? "arrived" : status.toLowerCase());
      return {
        status,
        stopReason,
        delegationId: request.delegationId,
        taskKind: "travel",
        originalTarget: request.target,
        arrival: request.arrival ?? { kind: "near", radius: 1, metric: "horizontal" },
        targetSource: null,
        allowedModes: ["walk", "step", "drop", "jump"],
        scope: null,
        start: { ...body.state.position },
        lastPosition: { ...body.state.position },
        lastMeasure: null,
        progress: {
          targetDistance: null,
          remainingDistance: null,
          travelledDistance: 0,
          verticalDelta: 0,
          lastConfirmedSegment: -1,
        },
        budget: {
          limits: {
            maxWallTimeMs: 60_000,
            maxDistance: 128,
            maxSegments: 64,
            maxActions: 128,
            maxSearchRuns: 8,
            maxSearchNodes: 20_000,
            maxSearchEdges: 40_000,
            maxSurfaceReads: 512,
            maxSections: 32,
            maxVerifications: 128,
            maxFrontierProbes: 16,
            maxReplans: 8,
            perSegmentTimeoutMs: 5000,
          },
          used: {
            wallTimeMs: 0,
            distance: 0,
            segments: 0,
            actions: 0,
            searchRuns: 1,
            searchNodes: 0,
            searchEdges: 0,
            surfaceReads: 0,
            sectionsPrepared: 0,
            verifications: 0,
            frontierProbes: 0,
            replans: 0,
          },
          remaining: {
            wallTimeMs: 60_000,
            distance: 128,
            segments: 64,
            actions: 128,
            searchRuns: 7,
            verifications: 128,
            frontierProbes: 16,
          },
        },
        trace: [],
        segments: [],
        actions: [],
        evidence: { captureIds: [], actionIds: [], operationIds: [], spatialSearchRuns: [] },
        continuation: null,
        displacementUnknown: false,
        diagnostics: Object.freeze([...(options.diagnostics ?? [])]),
        summary: options.summary ?? status,
      } as MinecraftTravelResult;
    },
  };
}
