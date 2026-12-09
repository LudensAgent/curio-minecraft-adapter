/**
 * Trusted world/space/frame identity for the Minecraft spatial bridge.
 *
 * Composition supplies `worldId`, `generation` and the adapter's trusted
 * `worldIdentity`. The backend receives a derived world id that isolates
 * generations; the derivation is deterministic and recorded in `describe`.
 */

import { isAbsolute } from "node:path";

import type {
  SpatialAxis,
  SpatialFrame,
  SpatialRepresentationKind,
  SpatialScope,
  SpatialWorldBinding,
} from "@ludensagent/cognitive-resources/spatial/contracts";
import type { ResourceRef } from "@ludensagent/cognitive-resources/contracts";

import {
  MINECRAFT_SPATIAL_FRAME_ID,
  MINECRAFT_SPATIAL_FRAME_REVISION,
  MINECRAFT_SPATIAL_GAME_ID,
  MINECRAFT_SPATIAL_PACKAGE_ID,
  MINECRAFT_SPATIAL_PROVIDER_ID,
  MINECRAFT_SPATIAL_SOURCE_ID,
  MinecraftSpatialError,
  type MinecraftSpatialMemoryConfig,
  type ResolvedSpatialConfig,
} from "./types.ts";

const MINIMUM_SQLITE_NODE_MAJOR = 20;

const AXES: readonly SpatialAxis[] = Object.freeze([
  Object.freeze({ name: "x", unit: "block", direction: "+x" }),
  Object.freeze({ name: "y", unit: "block", direction: "+y" }),
  Object.freeze({ name: "z", unit: "block", direction: "+z" }),
]);

const FRAME: SpatialFrame = Object.freeze({
  kind: "metric-3d",
  axes: AXES,
  unit: "block",
  origin: Object.freeze([0, 0, 0]),
  resolution: 1,
  orientation: "minecraft:right-handed-y-up",
  up: "+y",
  revision: MINECRAFT_SPATIAL_FRAME_REVISION,
});

const FRAME_REF: ResourceRef = Object.freeze({
  providerId: MINECRAFT_SPATIAL_PROVIDER_ID,
  resourceType: "spatial-frame",
  resourceId: MINECRAFT_SPATIAL_FRAME_ID,
  revision: MINECRAFT_SPATIAL_FRAME_REVISION,
});

export const SPATIAL_REPRESENTATION: SpatialRepresentationKind = "voxel-3d";

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new MinecraftSpatialError(
      "invalid_config",
      `${field} must be a non-empty string`
    );
  }
  return value;
}

function requireEpoch(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new MinecraftSpatialError(
      "invalid_config",
      `${field} must be a non-negative safe integer`
    );
  }
  return value as number;
}

/** Deterministic isolation of a world generation inside one backend database. */
export function deriveBackendWorldId(worldId: string, generation: string): string {
  return `${MINECRAFT_SPATIAL_GAME_ID}:${encodeURIComponent(worldId)}@${encodeURIComponent(generation)}`;
}

export function resolveSpatialConfig(
  config: MinecraftSpatialMemoryConfig
): ResolvedSpatialConfig {
  if (config === null || typeof config !== "object") {
    throw new MinecraftSpatialError("invalid_config", "spatial config is required");
  }
  if (typeof config.databasePath !== "string" || config.databasePath.length === 0) {
    throw new MinecraftSpatialError(
      "invalid_config",
      "databasePath must be a non-empty absolute path"
    );
  }
  if (!isAbsolute(config.databasePath)) {
    throw new MinecraftSpatialError(
      "invalid_config",
      `databasePath must be absolute, got "${config.databasePath}"`
    );
  }
  const world = config.world;
  if (world === null || typeof world !== "object") {
    throw new MinecraftSpatialError("invalid_config", "world scope is required");
  }
  const worldId = requireNonEmpty(world.worldId, "world.worldId");
  const generation = requireNonEmpty(world.generation, "world.generation");
  requireNonEmpty(world.adapterWorldIdentity, "world.adapterWorldIdentity");
  const worldKey =
    world.worldKey === undefined
      ? undefined
      : requireNonEmpty(world.worldKey, "world.worldKey");
  requireEpoch(config.sourceEpoch, "sourceEpoch");
  const gameVersion =
    config.gameVersion === undefined
      ? "1.20.1"
      : requireNonEmpty(config.gameVersion, "gameVersion");
  const providerId =
    config.providerId === undefined
      ? MINECRAFT_SPATIAL_PROVIDER_ID
      : requireNonEmpty(config.providerId, "providerId");
  if (
    config.environmentRevision !== undefined &&
    (typeof config.environmentRevision !== "string" ||
      config.environmentRevision.length === 0)
  ) {
    throw new MinecraftSpatialError(
      "invalid_config",
      "environmentRevision must be a non-empty string when provided"
    );
  }
  if (
    config.adapterOwnerId !== undefined &&
    (typeof config.adapterOwnerId !== "string" ||
      config.adapterOwnerId.length === 0)
  ) {
    throw new MinecraftSpatialError(
      "invalid_config",
      "adapterOwnerId must be a non-empty string when provided"
    );
  }
  const timeoutMs = config.timeoutMs ?? 30_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new MinecraftSpatialError(
      "invalid_config",
      "timeoutMs must be a positive finite number"
    );
  }
  return Object.freeze({
    databasePath: config.databasePath,
    world: Object.freeze({
      worldId,
      generation,
      ...(worldKey === undefined ? {} : { worldKey }),
      adapterWorldIdentity: world.adapterWorldIdentity,
    }),
    backendWorldId: deriveBackendWorldId(worldId, generation),
    gameVersion,
    providerId,
    ...(config.environmentRevision === undefined
      ? {}
      : { environmentRevision: config.environmentRevision }),
    ...(config.adapterOwnerId === undefined
      ? {}
      : { adapterOwnerId: config.adapterOwnerId }),
    residency: config.residency,
    timeoutMs,
    staleRestoredEvidence: config.staleRestoredEvidence === true,
  });
}

/** The SQLite entry requires Node >= 20; check without touching the filesystem. */
export function assertSupportedRuntime(): void {
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isSafeInteger(major) || major < MINIMUM_SQLITE_NODE_MAJOR) {
    throw new MinecraftSpatialError(
      "unsupported_runtime",
      `@ludensagent/minecraft-3d-memory/storage/sqlite requires Node >= ${MINIMUM_SQLITE_NODE_MAJOR}; running ${process.versions.node}`
    );
  }
}

export function spatialFrame(): SpatialFrame {
  return FRAME;
}

function frameRefFor(config: ResolvedSpatialConfig): ResourceRef {
  return Object.freeze({
    ...FRAME_REF,
    providerId: config.providerId,
  });
}

export function defaultSessionId(generation: string, sourceEpoch: number): string {
  return `minecraft-spatial:${encodeURIComponent(generation)}:${sourceEpoch}`;
}

function sharedIdentity(
  config: ResolvedSpatialConfig,
  sessionId: string
): {
  readonly gameId: string;
  readonly gameVersion: string;
  readonly sourceId: string;
  readonly adapterId: string;
  readonly packageId: string;
  readonly worldKey?: string;
  readonly environmentRevision?: string;
  readonly environmentBindingId?: string;
} {
  return {
    gameId: MINECRAFT_SPATIAL_GAME_ID,
    gameVersion: config.gameVersion,
    sourceId: MINECRAFT_SPATIAL_SOURCE_ID,
    ...(config.world.worldKey === undefined
      ? {}
      : { worldKey: config.world.worldKey }),
    adapterId: MINECRAFT_SPATIAL_SOURCE_ID,
    packageId: MINECRAFT_SPATIAL_PACKAGE_ID,
    ...(config.environmentRevision === undefined
      ? {}
      : { environmentRevision: config.environmentRevision }),
    ...(sessionId.length === 0 ? {} : { environmentBindingId: sessionId }),
  };
}

export function createSpatialScope(
  config: ResolvedSpatialConfig,
  spaceId: string,
  sourceEpoch: number,
  sessionId: string
): SpatialScope {
  if (typeof spaceId !== "string" || spaceId.length === 0) {
    throw new MinecraftSpatialError("scope_mismatch", "spaceId is required");
  }
  return Object.freeze({
    worldId: config.world.worldId,
    generation: config.world.generation,
    spaceId,
    representation: SPATIAL_REPRESENTATION,
    frameRef: frameRefFor(config),
    sourceProviderId: config.providerId,
    sourceEpoch: String(sourceEpoch),
    ...sharedIdentity(config, sessionId),
  });
}

export function createSpatialWorldBinding(
  config: ResolvedSpatialConfig,
  sourceEpoch: number,
  sessionId: string
): SpatialWorldBinding {
  return Object.freeze({
    worldId: config.world.worldId,
    generation: config.world.generation,
    sourceProviderId: config.providerId,
    sourceEpoch: String(sourceEpoch),
    ...sharedIdentity(config, sessionId),
  });
}

/** True when a caller-supplied scope belongs to this provider instance. */
export function scopeMatches(
  scope: SpatialScope,
  config: ResolvedSpatialConfig,
  sourceEpoch: number
): boolean {
  return (
    scope.worldId === config.world.worldId &&
    scope.generation === config.world.generation &&
    scope.sourceProviderId === config.providerId &&
    scope.sourceEpoch === String(sourceEpoch) &&
    scope.representation === SPATIAL_REPRESENTATION
  );
}
