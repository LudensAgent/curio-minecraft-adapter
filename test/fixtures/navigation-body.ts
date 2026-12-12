/**
 * Controlled B05 body for navigation state-machine tests.
 *
 * It updates one measured feet position and returns typed action receipts.
 * Movement here is exact and instantaneous unless a test delays it; real
 * Minecraft collision, physics and landing are not simulated.
 */

import type {
  MinecraftActionResult,
  MinecraftClimbSegmentActionRequest,
  MinecraftLookActionRequest,
  MinecraftMoveStepActionRequest,
  MinecraftPressKeysActionRequest,
  MinecraftWalkContinuationRequest,
  MinecraftWalkWaypointsActionRequest,
} from "../../src/actions/types.ts";
import type {
  MinecraftObservation,
  MinecraftObservationSnapshot,
} from "../../src/perception/snapshot.ts";
import type {
  MinecraftNavigationActionExecutor,
  MinecraftNavigationBody,
  MinecraftNavigationVec3,
} from "../../src/navigation/types.ts";
import {
  ADAPTER_OWNER_ID,
  ADAPTER_WORLD_IDENTITY,
  EPOCH,
  GENERATION,
} from "./spatial-fixtures.ts";
import { NAVIGATION_NOW } from "./navigation-fixtures.ts";

const DIRECTION_VECTORS: Record<string, { x: number; z: number }> = {
  N: { x: 0, z: -1 },
  NE: { x: Math.SQRT1_2, z: -Math.SQRT1_2 },
  E: { x: 1, z: 0 },
  SE: { x: Math.SQRT1_2, z: Math.SQRT1_2 },
  S: { x: 0, z: 1 },
  SW: { x: -Math.SQRT1_2, z: Math.SQRT1_2 },
  W: { x: -1, z: 0 },
  NW: { x: -Math.SQRT1_2, z: -Math.SQRT1_2 },
};

export interface FakeBodyOptions {
  readonly position?: MinecraftNavigationVec3;
  /** True when the cell is a full solid block. */
  readonly solid?: (x: number, y: number, z: number) => boolean;
  /** Delay one moveStep; the signal is observed. */
  readonly slowMoveMs?: number;
  /** Move half the requested distance before waiting for the signal. */
  readonly halfMoveThenWait?: boolean;
  /** Measured feet offset after the first walk window (re-anchor realism). */
  readonly walkEndOffset?: number;
  /** Overrides the built-in simulation for one action. */
  readonly look?: (request: MinecraftLookActionRequest) => Promise<MinecraftActionResult>;
  readonly move?: (request: MinecraftMoveStepActionRequest) => Promise<MinecraftActionResult>;
  readonly press?: (request: MinecraftPressKeysActionRequest) => Promise<MinecraftActionResult>;
  readonly walk?: (request: MinecraftWalkWaypointsActionRequest) => Promise<MinecraftActionResult>;
  readonly climb?: (request: MinecraftClimbSegmentActionRequest) => Promise<MinecraftActionResult>;
  /** Omit climbSegment on actions to simulate a body without climb execution support. */
  readonly disableClimbSegment?: boolean;
  /** Forces the reported grounded state; defaults to support detection. */
  readonly grounded?: boolean;
  /** Overrides reported adapter identity fields. */
  readonly identity?: {
    readonly worldIdentity?: string;
    readonly dimension?: string;
    readonly sourceEpoch?: number;
    readonly environmentRevision?: string;
  };
  /** Whether the first nearby entity is also the current-view crosshair target. */
  readonly cursorTarget?: boolean;
  /** Entities reported by the next snapshots. */
  readonly visibleEntities?: readonly {
    readonly entityId: string;
    readonly type: string;
    readonly distance: number;
    readonly position: MinecraftNavigationVec3;
  }[];
  /** Return unknown gaps for exact samples instead of observable states. */
  readonly ignoreSampleCells?: boolean;
  /** Throw when a snapshot requests exact cells. */
  readonly sampleCellsError?: string;
}

export interface FakeBody extends MinecraftNavigationBody {
  readonly calls: {
    look: number;
    moveStep: number;
    pressKeys: number;
    walkWaypoints: number;
    climbSegment: number;
    windowProviders: number;
    rolledWindows: number;
    sampledCells: number;
  };
  readonly position: MinecraftNavigationVec3;
  readonly captures: number;
  setPosition(position: MinecraftNavigationVec3): void;
}

function observation(
  key: string,
  propertyName: string,
  subject: MinecraftObservation["subject"],
  value: MinecraftObservation["value"],
  origin: MinecraftObservation["origin"] = "local_sensor"
): MinecraftObservation {
  return Object.freeze({
    key,
    subject,
    property: { namespace: "minecraft" as const, name: propertyName },
    status: "observed",
    value,
    origin,
    observedAt: NAVIGATION_NOW,
    method: "fixture",
    evidenceRef: key,
  });
}

function booleanObservation(
  key: string,
  propertyName: string,
  subject: MinecraftObservation["subject"],
  value: boolean
): MinecraftObservation {
  return observation(key, propertyName, subject, { type: "boolean", value });
}

function actionReceipt(
  actionId: string,
  actionType: MinecraftActionResult["actionType"],
  status: MinecraftActionResult["status"],
  stopReason: string | null,
  position: MinecraftNavigationVec3,
  waypointProgress?: { readonly reached: number; readonly total: number }
): MinecraftActionResult {
  return Object.freeze({
    actionId,
    actionType,
    status,
    ...(waypointProgress === undefined ? {} : { waypointProgress }),
    acceptedAt: NAVIGATION_NOW,
    startedAt: NAVIGATION_NOW,
    returnedAt: NAVIGATION_NOW,
    sourceEpoch: EPOCH,
    environmentRevision: "fixture-env:overworld",
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    worldGeneration: GENERATION,
    ownerId: ADAPTER_OWNER_ID,
    dimension: "overworld",
    target: { position: { ...position } },
    inputs: {},
    sdkOutcome: "returned",
    observedOutcome: status === "completed" ? "confirmed" : status === "unknown" ? "unknown" : "not_observed",
    stopReason,
    expectedEffects: [],
    observedEffects: [],
    effectsKnown: status !== "unknown",
    attribution: status === "completed" ? "exact_target_effect" : "observed_but_unattributed",
    beforeCaptureId: null,
    afterCaptureId: null,
    sourceEventIds: [],
    eventSequences: [],
    evidenceRefs: [],
    resourceChanges: [],
    controlState: Object.freeze({
      keys: Object.freeze([]),
      released: status !== "unknown",
      releaseConfirmed: status !== "unknown",
      unconfirmedKeys: Object.freeze([]),
    }),
    diagnostics: [],
    summary: `${actionType} ${status}`,
  });
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createFakeBody(options: FakeBodyOptions = {}): FakeBody {
  let feet: MinecraftNavigationVec3 = Object.freeze({
    x: options.position?.x ?? 0.5,
    y: options.position?.y ?? 64,
    z: options.position?.z ?? 0.5,
  });
  let onGround = true;
  let yaw = 0;
  let captureSeq = 0;
  let actionSeq = 0;
  const calls = {
    look: 0,
    moveStep: 0,
    pressKeys: 0,
    walkWaypoints: 0,
    climbSegment: 0,
    windowProviders: 0,
    rolledWindows: 0,
    sampledCells: 0,
  };
  const solid =
    options.solid ??
    ((_x: number, y: number, _z: number) => y === 63);

  function snapshot(request?: {
    readonly sampleCells?: readonly MinecraftNavigationVec3[];
  }): MinecraftObservationSnapshot {
    captureSeq += 1;
    const requestedSamples = request?.sampleCells ?? [];
    calls.sampledCells += new Set(
      requestedSamples.map((cell) => `${cell.x},${cell.y},${cell.z}`)
    ).size;
    if (requestedSamples.length > 0 && options.sampleCellsError !== undefined) {
      throw new Error(options.sampleCellsError);
    }
    const supportPosition = Object.freeze({
      x: Math.floor(feet.x),
      y: Math.floor(feet.y - 0.05),
      z: Math.floor(feet.z),
    });
    const supportName = solid(supportPosition.x, supportPosition.y, supportPosition.z)
      ? "stone"
      : "air";
    const observations: MinecraftObservation[] = [
      observation("environment.online_state", "environment.online_state", { kind: "world" }, { type: "enum", value: "online", namespace: "minecraft" }, "reported"),
      observation("environment.dimension", "environment.dimension", { kind: "world" }, { type: "string", value: "overworld" }, "reported"),
      observation("self.position", "self.position", { kind: "self" }, { type: "json", schemaId: "minecraft.vec3.v1", value: { ...feet } }),
      observation("self.eye_position", "self.eye_position", { kind: "self" }, { type: "json", schemaId: "minecraft.vec3.v1", value: { x: feet.x, y: feet.y + 1.62, z: feet.z } }),
      booleanObservation("self.on_ground", "self.on_ground", { kind: "self" }, options.grounded ?? onGround),
      observation(
        "world.support_block",
        "world.support_block",
        { kind: "block", position: supportPosition },
        { type: "json", schemaId: "minecraft.block_state.v1", value: { name: supportName, properties: {} } }
      ),
    ];
    const sampled = new Set<string>([
      `${supportPosition.x},${supportPosition.y},${supportPosition.z}`,
    ]);
    for (const cell of request?.sampleCells ?? []) {
      const key = `${cell.x},${cell.y},${cell.z}`;
      if (sampled.has(key)) continue;
      sampled.add(key);
      if (options.ignoreSampleCells === true) {
        observations.push(
          Object.freeze({
            key: `sample:${key}`,
            subject: {
              kind: "block" as const,
              position: { x: cell.x, y: cell.y, z: cell.z },
            },
            property: {
              namespace: "minecraft" as const,
              name: "block",
            },
            status: "unknown" as const,
            origin: "local_sensor" as const,
            observedAt: NAVIGATION_NOW,
            method: "fixture",
            evidenceRef: `sample:${key}`,
          })
        );
        continue;
      }
      observations.push(
        observation(
          `sample:${key}`,
          "world.sample_block",
          { kind: "block", position: { x: cell.x, y: cell.y, z: cell.z } },
          {
            type: "json",
            schemaId: "minecraft.block_state.v1",
            value: {
              name: solid(cell.x, cell.y, cell.z) ? "stone" : "air",
              properties: {},
            },
          }
        )
      );
    }
    const visibleEntities = options.visibleEntities ?? [];
    if (options.cursorTarget !== false && visibleEntities.length > 0) {
      const target = visibleEntities[0]!;
      observations.push(
        observation(
          "view.target_entity",
          "view.target_entity",
          { kind: "entity", entityId: target.entityId },
          {
            type: "json",
            schemaId: "minecraft.entity_hit.v1",
            value: {
              entityId: target.entityId,
              name: target.type,
              position: { ...target.position },
            },
          },
          "current_view"
        )
      );
    }
    for (const entity of visibleEntities) {
      const subject = { kind: "entity" as const, entityId: entity.entityId };
      const prefix = `entity.${entity.entityId}`;
      observations.push(
        observation(`${prefix}.type`, "entity.type", subject, { type: "string", value: entity.type }),
        observation(`${prefix}.name`, "entity.name", subject, { type: "string", value: entity.type }),
        observation(`${prefix}.position`, "entity.position", subject, { type: "json", schemaId: "minecraft.vec3.v1", value: { ...entity.position } }),
        observation(`${prefix}.distance`, "entity.distance", subject, { type: "number", value: entity.distance, unit: "block" })
      );
    }
    return Object.freeze({
      captureId: `fixture-capture-${captureSeq}`,
      snapshotSeq: captureSeq,
      capturedAt: NAVIGATION_NOW,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: EPOCH,
      environmentRevision: "fixture-env:overworld",
      worldIdentity: ADAPTER_WORLD_IDENTITY,
      dimension: "overworld",
      onlineState: "online",
      scope: Object.freeze({
        radius: 16,
        maxEntities: 24,
        maxInventorySlots: 46,
        observations: observations.length,
        truncated: false,
        domains: Object.freeze(["environment", "self", "blocks"] as const),
      }),
      completeness: "partial",
      observations: Object.freeze(observations),
    });
  }

  function supported(x: number, y: number, z: number): boolean {
    return solid(Math.floor(x), Math.floor(y - 1), Math.floor(z));
  }

  const actions: MinecraftNavigationActionExecutor = {
    async look(request: MinecraftLookActionRequest) {
      calls.look += 1;
      if (options.look !== undefined) return options.look(request);
      yaw = request.yaw;
      actionSeq += 1;
      return actionReceipt(`act-${actionSeq}`, "look", "completed", null, feet);
    },
    async moveStep(request: MinecraftMoveStepActionRequest) {
      calls.moveStep += 1;
      if (options.move !== undefined) return options.move(request);
      actionSeq += 1;
      const id = `act-${actionSeq}`;
      const vector = DIRECTION_VECTORS[request.direction];
      if (vector === undefined) {
        return actionReceipt(id, "move_step", "rejected", "invalid_input", feet);
      }
      const destination = {
        x: Math.floor(feet.x + vector.x * request.distance),
        y: Math.floor(feet.y + 0.05),
        z: Math.floor(feet.z + vector.z * request.distance),
      };
      if (solid(destination.x, destination.y, destination.z)) {
        return actionReceipt(id, "move_step", "partial", "blocked", feet);
      }
      const startFeet = feet;
      if (options.slowMoveMs !== undefined) {
        if (options.halfMoveThenWait === true) {
          feet = Object.freeze({
            x: startFeet.x + vector.x * (request.distance / 2),
            y: startFeet.y,
            z: startFeet.z + vector.z * (request.distance / 2),
          });
        }
        await abortableDelay(options.slowMoveMs, request.signal);
        if (request.signal?.aborted) {
          return actionReceipt(id, "move_step", "cancelled", "cancelled", feet);
        }
      }
      feet = Object.freeze({
        x: startFeet.x + vector.x * request.distance,
        y: startFeet.y,
        z: startFeet.z + vector.z * request.distance,
      });
      onGround = supported(feet.x, feet.y, feet.z);
      return actionReceipt(id, "move_step", "completed", null, feet);
    },
    async pressKeys(request: MinecraftPressKeysActionRequest) {
      calls.pressKeys += 1;
      if (options.press !== undefined) return options.press(request);
      actionSeq += 1;
      const id = `act-${actionSeq}`;
      const dx = Math.round(-Math.sin(yaw));
      const dz = Math.round(-Math.cos(yaw));
      const targetX = Math.floor(feet.x) + dx;
      const targetZ = Math.floor(feet.z) + dz;
      const feetY = Math.floor(feet.y + 0.05);
      let nextY = feetY;
      if (solid(targetX, feetY, targetZ)) {
        nextY = feetY + 1;
      } else if (!supported(targetX + 0.5, feetY, targetZ + 0.5)) {
        for (let drop = 1; drop <= 3; drop += 1) {
          if (solid(targetX, feetY - drop, targetZ)) {
            nextY = feetY - drop + 1;
            break;
          }
        }
      }
      await abortableDelay(request.durationMs > 0 ? 0 : 0, request.signal);
      if (request.signal?.aborted) {
        return actionReceipt(id, "press_keys", "cancelled", "cancelled", feet);
      }
      feet = Object.freeze({
        x: feet.x + dx,
        y: nextY,
        z: feet.z + dz,
      });
      onGround = supported(feet.x, feet.y, feet.z);
      return actionReceipt(id, "press_keys", "completed", null, feet);
    },
    async walkWaypoints(request: MinecraftWalkContinuationRequest) {
      calls.walkWaypoints += 1;
      if (options.walk !== undefined) return options.walk(request);
      actionSeq += 1;
      const id = `act-${actionSeq}`;
      let waypoints = request.waypoints;
      if (request.nextWindow !== undefined) {
        calls.windowProviders += 1;
        const extension = await request.nextWindow();
        if (extension !== null && extension.length > 0) {
          calls.rolledWindows += 1;
          waypoints = [...waypoints, ...extension];
        }
      }
      const total = waypoints.length;
      const last = waypoints[total - 1]!;
      let partialReached = 0;
      if (options.slowMoveMs !== undefined) {
        if (options.halfMoveThenWait === true) {
          partialReached = Math.floor(total / 2);
          const midpoint = waypoints[
            Math.max(0, partialReached - 1)
          ]!;
          feet = Object.freeze({ x: midpoint.x, y: midpoint.y, z: midpoint.z });
        }
        await abortableDelay(options.slowMoveMs, request.signal);
        if (request.signal?.aborted) {
          return actionReceipt(
            id,
            "walk_waypoints",
            "cancelled",
            "cancelled",
            feet,
            { reached: partialReached, total }
          );
        }
      }
      feet = Object.freeze({ x: last.x, y: last.y, z: last.z });
      if (
        options.walkEndOffset !== undefined &&
        calls.walkWaypoints === 1
      ) {
        feet = Object.freeze({
          x: feet.x + options.walkEndOffset,
          y: feet.y,
          z: feet.z,
        });
      }
      onGround = supported(feet.x, feet.y, feet.z);
      return actionReceipt(
        id,
        "walk_waypoints",
        "completed",
        null,
        feet,
        { reached: total, total }
      );
    },
    ...(options.disableClimbSegment === true
      ? {}
      : {
          async climbSegment(request: MinecraftClimbSegmentActionRequest) {
            calls.climbSegment += 1;
            if (options.climb) return options.climb(request);
            actionSeq += 1;
            const id = `act-${actionSeq}`;
            feet = Object.freeze({
              x: request.target.x,
              y: request.target.y,
              z: request.target.z,
            });
            onGround = supported(feet.x, feet.y, feet.z);
            return actionReceipt(id, "climb_segment", "completed", null, feet);
          },
        }),
  };

  return {
    actions,
    captureSnapshot: snapshot,
    readEnvironmentIdentity: () => ({
      worldIdentity: options.identity?.worldIdentity ?? ADAPTER_WORLD_IDENTITY,
      dimension: options.identity?.dimension ?? "overworld",
      sourceEpoch: options.identity?.sourceEpoch ?? EPOCH,
      environmentRevision:
        options.identity?.environmentRevision ?? "fixture-env:overworld",
    }),
    calls,
    get position() {
      return feet;
    },
    get captures() {
      return captureSeq;
    },
    setPosition(position: MinecraftNavigationVec3) {
      feet = Object.freeze({ ...position });
    },
  };
}
