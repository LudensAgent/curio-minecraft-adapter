/**
 * Deterministic B04/B05/B07 fixtures for the spatial tests.
 *
 * These are typed adapter evidence records, not a second backend model. They
 * let the tests state exactly which cells were observed and which were not.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MinecraftActionResult } from "../../src/actions/types.ts";
import type { MinecraftContainerFact } from "../../src/inventory/types.ts";
import type {
  MinecraftBlockPosition,
  MinecraftObservation,
  MinecraftObservationSnapshot,
} from "../../src/perception/snapshot.ts";
import {
  createMinecraftSpatialMemory,
  type MinecraftSpatialMemory,
  type MinecraftSpatialMemoryConfig,
} from "../../src/spatial/index.ts";

export const ADAPTER_WORLD_IDENTITY = "trusted-world:alpha";
export const WORLD_ID = "save-alpha";
export const GENERATION = "gen-1";
export const EPOCH = 3;
export const SESSION_ID = "session-a";
export const ADAPTER_OWNER_ID = "fixture-owner";

export function blockObservation(
  position: MinecraftBlockPosition,
  name: string | null,
  options: {
    readonly observedAt?: number;
    readonly key?: string;
    readonly origin?: MinecraftObservation["origin"];
    readonly status?: MinecraftObservation["status"];
    readonly method?: string;
  } = {}
): MinecraftObservation {
  const key = options.key ?? `block:${position.x},${position.y},${position.z}`;
  const status = options.status ?? (name === null ? "unknown" : "observed");
  return Object.freeze({
    key,
    subject: { kind: "block" as const, position },
    property: { namespace: "minecraft" as const, name: "block" },
    status,
    ...(status === "observed" && name !== null
      ? { value: { type: "string" as const, value: name } }
      : {}),
    origin: options.origin ?? "current_view",
    observedAt: options.observedAt ?? 1_700_000_000_000,
    method: options.method ?? "bot.blockAt",
    evidenceRef: key,
  });
}

export function snapshotOf(
  observations: readonly MinecraftObservation[],
  options: {
    readonly sourceEpoch?: number;
    readonly dimension?: string;
    readonly worldIdentity?: string;
    readonly onlineState?: MinecraftObservationSnapshot["onlineState"];
    readonly capturedAt?: number;
  } = {}
): MinecraftObservationSnapshot {
  const capturedAt = options.capturedAt ?? 1_700_000_000_000;
  return Object.freeze({
    captureId: `fixture:${capturedAt}`,
    snapshotSeq: 1,
    capturedAt,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: options.sourceEpoch ?? EPOCH,
    environmentRevision: `fixture-env:${options.dimension ?? "overworld"}`,
    worldIdentity: options.worldIdentity ?? ADAPTER_WORLD_IDENTITY,
    dimension: options.dimension ?? "overworld",
    onlineState: options.onlineState ?? "online",
    scope: Object.freeze({
      radius: 16,
      maxEntities: 24,
      maxInventorySlots: 46,
      observations: observations.length,
      truncated: false,
      domains: Object.freeze(["blocks"] as const),
    }),
    completeness: "partial",
    observations: Object.freeze([...observations]),
  });
}

export function actionResult(
  overrides: Partial<MinecraftActionResult> = {}
): MinecraftActionResult {
  return Object.freeze({
    actionId: "action-1",
    actionType: "mine_cell",
    status: "completed",
    acceptedAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_001,
    returnedAt: 1_700_000_000_002,
    sourceEpoch: EPOCH,
    environmentRevision: "fixture-env:overworld",
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    worldGeneration: GENERATION,
    ownerId: ADAPTER_OWNER_ID,
    dimension: "overworld",
    target: { position: { x: 1, y: 64, z: 0 } },
    inputs: {},
    sdkOutcome: "returned",
    observedOutcome: "confirmed",
    stopReason: null,
    expectedEffects: [],
    observedEffects: [
      {
        kind: "block.identity",
        target: "1,64,0",
        observed: { name: "stone", properties: { axis: "y" }, stateId: 7 },
        source: "readback" as const,
        observedAt: 1_700_000_000_000,
      },
      {
        kind: "block.identity",
        target: "1,64,0",
        observed: { name: "air", stateId: 0 },
        source: "readback" as const,
        observedAt: 1_700_000_000_002,
      },
    ],
    effectsKnown: true,
    attribution: "exact_target_effect",
    beforeCaptureId: "before",
    afterCaptureId: "after",
    sourceEventIds: [],
    eventSequences: [],
    evidenceRefs: [],
    resourceChanges: [],
    controlState: null,
    diagnostics: [],
    summary: "fixture",
    ...overrides,
  });
}

export function containerFact(
  overrides: Partial<MinecraftContainerFact> = {}
): MinecraftContainerFact {
  return Object.freeze({
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    worldGeneration: GENERATION,
    ownerId: ADAPTER_OWNER_ID,
    dimension: "overworld",
    sourceEpoch: EPOCH,
    position: { x: 4, y: 64, z: 4 },
    blockName: "chest",
    observedAt: 1_700_000_000_000,
    stale: false,
    confirmedEmpty: false,
    slots: Object.freeze([
      Object.freeze({
        namespace: "window",
        slot: 0,
        item: Object.freeze({
          name: "diamond",
          count: 3,
          type: null,
          metadata: null,
          nbtHash: null,
          durabilityUsed: null,
          maxDurability: null,
          customName: null,
          enchants: null,
          slot: 0,
        }),
      }),
    ]),
    ...overrides,
  });
}

export interface SpatialHarness {
  readonly memory: MinecraftSpatialMemory;
  readonly directory: string;
  readonly databasePath: string;
  readonly config: MinecraftSpatialMemoryConfig;
  dispose(): Promise<void>;
}

export async function createSpatialHarness(
  overrides: Partial<MinecraftSpatialMemoryConfig> = {}
): Promise<SpatialHarness> {
  const directory = await mkdtemp(join(tmpdir(), "ludens-spatial-"));
  const databasePath = join(directory, "spatial.sqlite");
  const config: MinecraftSpatialMemoryConfig = {
    databasePath,
    sourceEpoch: EPOCH,
    sessionId: SESSION_ID,
    world: {
      worldId: WORLD_ID,
      generation: GENERATION,
      adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
    },
    ...overrides,
  };
  const memory = createMinecraftSpatialMemory(config);
  return {
    memory,
    directory,
    databasePath,
    config,
    async dispose() {
      try {
        await memory.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

export function scopeFor(
  memory: MinecraftSpatialMemory,
  spaceId = "overworld"
) {
  return memory.createScope(spaceId);
}

export function contextFor(
  memory: MinecraftSpatialMemory,
  spaceId = "overworld",
  signal?: AbortSignal
) {
  return Object.freeze({
    scope: Object.freeze({ type: "world" as const, worldId: WORLD_ID }),
    spatialScope: scopeFor(memory, spaceId),
    ...(signal === undefined ? {} : { signal }),
  });
}
