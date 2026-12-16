/**
 * `GameAdapterModule` for the Minecraft reference adapter.
 *
 * The module owns one Host per composition deployment. The Host owns the
 * connection and the shared ledger, and hands each Session a lease over the
 * same owner. A disconnect is repaired by the Host: it builds a new owner,
 * keeps the same event-source object, and advances the source epoch so the
 * composition layer can fence old callbacks.
 *
 * The module never registers L6 skills, never chooses a target or a strategy,
 * and never loads code from a manifest path. It binds the trusted L6 catalog
 * supplied by composition to the adapter's builtin Base templates.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type {
  AdapterEnvironmentFacts,
  AdapterHealth,
  AdapterHostInput,
  AdapterLease,
  AdapterRunObservation,
  AdapterSpatialIdentity,
  GameAdapterHost,
  GameAdapterModule,
} from "@ludensagent/composition/adapter-module";
import type { WorldObservationBatch } from "@ludensagent/cognitive-resources/world";
import type {
  CloseResult,
  SnapshotLimits,
  SpatialCheckpointResult,
} from "@ludensagent/minecraft-3d-memory/storage/sqlite";
import type { SpatialFactsPort } from "@ludensagent/cognitive-resources/spatial";
import type { AdapterSpatialOptions } from "@ludensagent/composition/adapter-module";
import type {
  AdapterInitialContext,
  GameAdapterPort,
  SpatialBlueprintBounds,
  SpatialBlueprintObservedCell,
} from "@ludensagent/core/extensions";
import type {
  GameEventNormalizer,
  GameEventSource,
  GameEventSourceCapabilities,
} from "@ludensagent/core/events";
import type {
  AdapterEffectDeclaration,
  BaseSkillImplementation,
  ExecutionBindingRef,
  SkillAdapterPort,
} from "@ludensagent/execution";

import {
  createMinecraftAdapter,
  minecraftAdapterManifest,
  type MinecraftAdapter,
  type MinecraftBlockPosition,
  type MinecraftBotFactory,
  type MinecraftObservation,
} from "./index.ts";
import {
  isMinecraftRawEvent,
  type DamageDirection,
  type DamageDirectionSource,
} from "./events/source.ts";
import {
  formatEquipmentSummaryFromSnapshot,
  MINECRAFT_REFLEX_DOMAIN_SPEC,
} from "./events/reflex-domain.ts";
import {
  createMinecraftBaseTemplates,
  type MinecraftBaseTemplate,
} from "./base/templates.ts";
import type {
  MinecraftActionPort,
  MinecraftActionResult,
} from "./actions/types.ts";
import type {
  MinecraftBaseActionImplementation,
  MinecraftBaseActionOutcome,
} from "./operations/port.ts";
import {
  mapContainerFactsToBatches,
  mapMinecraftSnapshotToBatches,
} from "./observations/intake.ts";
import { formatRememberedStorageObservation } from "./inventory/ledger.ts";
import {
  formatSpatialMemoryFreshnessNote,
  formatUndergroundVisitedSummary,
  formatVisitedBiomesSummary,
  formatVisitedCoverageGaps,
  formatVisitedExtentSummary,
  resolveConnectedSurfaceExit,
  summarizeVisitedExtent,
  type BlockReadSeam,
} from "./spatial/footprints.ts";
import {
  formatRecentlyQueriedResourcesObservation,
  MAX_RECENT_QUERIED_RESOURCES,
} from "./spatial/recent-queried-resources.ts";
import {
  formatExplosionCratersObservation,
  loadExplosionCraters,
  reconcileExplosionCraters,
  recordExplosionCrater,
  saveExplosionCraters,
  type TrackedExplosionCrater,
} from "./spatial/explosion-craters.ts";
import {
  createMinecraftSpatialMemory,
  MINECRAFT_SPATIAL_FRAME_ID,
  MINECRAFT_SPATIAL_FRAME_REVISION,
  MINECRAFT_SPATIAL_PROVIDER_ID,
  MINECRAFT_SPATIAL_RECALL_VOCABULARY,
  summarizeObservedBoxCoverage,
  type MinecraftSpatialMemory,
  type MinecraftSpatialRecallConcept,
} from "./spatial/index.ts";
import { createMinecraftNavigation } from "./navigation/index.ts";
import type { MinecraftNavigation } from "./navigation/types.ts";
import { cellKey } from "./actions/targets.ts";
import { sameCell } from "./navigation/coordinates.ts";
import { finiteVec3 } from "./capabilities/common.ts";
import { createMinecraftCapabilities } from "./capabilities/index.ts";
import { AIR_BLOCKS, feetOf, jsonValue } from "./capabilities/observe.ts";
import type { MinecraftCapabilities } from "./capabilities/types.ts";
import {
  formatHorizonObservation,
  resolveHorizonScanConfig,
  scanMinecraftHorizon,
  type MinecraftHorizonScanConfig,
  type MinecraftHorizonScanResult,
} from "./perception/horizon.ts";
import { PerceptionWorkerHost } from "./perception/perception-worker-host.ts";
import {
  resolveVisibilityLimits,
  scanMinecraftVisibility,
  type MinecraftVisibilityLimits,
  type MinecraftVisibilityPose,
  type MinecraftVisibilityScanResult,
} from "./perception/visibility.ts";
import {
  MinecraftVisibilityScheduler,
  resolveVisibilitySchedule,
  type MinecraftVisibilityScheduleConfig,
  type MinecraftVisibilityScanTrigger,
  type MinecraftVisibilitySchedulerDiagnostics,
  type MinecraftVisibilitySchedulerTimers,
} from "./perception/visibility-scheduler.ts";
import { readMinecraftVisibilitySeam } from "./perception/visibility-seam.ts";
import {
  isBlockVisuallyObserved,
  isOpaqueOcclusionBlock,
  MAX_BLOCK_READS,
  type MinecraftBlockReadFact,
} from "./perception/blocks.ts";
import {
  resolveEntityVisibilityConfig,
  scanMinecraftEntities,
  type MinecraftEntityVisibilityConfig,
  type MinecraftEntityVisibilityResult,
} from "./perception/entity-visibility.ts";
import {
  castVisibilityRay,
  visibilityViewDirection,
  type MinecraftVisibilityScope,
} from "./perception/visibility.ts";
import {
  compassLabelFromBearing,
  MinecraftSoundBuffer,
  resolveSoundBufferConfig,
  soundDistanceBand,
  type MinecraftSoundBufferConfig,
  type MinecraftSoundCategory,
  type MinecraftSoundClue,
  type MinecraftSoundDistanceBand,
  type MinecraftSoundSignal,
} from "./perception/sound.ts";
import {
  MinecraftProgressionTracker,
  type MinecraftProgressionSummary,
} from "./perception/progression.ts";
import {
  bindSpatialSourceContext,
  ingestVisionBatch,
  readSpatialVisionCell,
  type CreateMinecraftSpatialMemoryOptions,
} from "./spatial/memory.ts";
import {
  createCorridorEntryConnectivityChecker,
  isRealDescentCorridor,
  rankCorridorEntryConnectivity,
} from "./spatial/corridor-connectivity.ts";
import type { MinecraftSpatialVisionIngestReport } from "./spatial/types.ts";
import { MINECRAFT_BLUEPRINT_DESIGN_SPEC } from "./blueprint-design.ts";
import {
  DEFAULT_OBSERVER_HOST,
  isLoopbackHost,
  type MinecraftBotLifecycleEvent,
  type MinecraftObserverBridge,
  type MinecraftObserverBridgeFactory,
  type MinecraftObserverConfig,
  type MinecraftSurfaceSpot,
} from "./observer.ts";

export const MINECRAFT_MODULE_ID = "@ludensagent/minecraft-adapter";
export const MINECRAFT_RUNTIME_VERSION = minecraftAdapterManifest.extensionVersion;
export const MINECRAFT_ADAPTER_ID = minecraftAdapterManifest.adapterId;
export const MINECRAFT_GAME_ID = minecraftAdapterManifest.gameId;

const MINECRAFT_NON_STANDABLE_SPATIAL_MATERIALS: readonly string[] = Object.freeze([
  "water",
  "flowing_water",
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "bubble_column",
  "powder_snow",
]);

export interface MinecraftModuleConnection {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly version: string;
  /** Opt-in per-Session switch to expose the read-only Mineflayer observer seam. */
  readonly observerEnabled?: boolean;
  /** Optional loopback bind host for an observer bridge (defaults to 127.0.0.1). */
  readonly observerHost?: string;
  /** Optional local TCP port (1..65535) for an observer bridge. */
  readonly observerPort?: number;
}

const CONNECTION_KEYS = new Set([
  "host",
  "port",
  "username",
  "version",
  "observerEnabled",
  "observerHost",
  "observerPort",
]);

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`minecraft connection.${field} must be a non-empty string`);
  }
  return value;
}

/** Validates operator connection input once at the module boundary. */
export function readMinecraftModuleConnection(
  value: unknown
): MinecraftModuleConnection {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("minecraft connection must be an object");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!CONNECTION_KEYS.has(key)) {
      throw new TypeError(`minecraft connection has an unknown field: ${key}`);
    }
  }
  const port = record.port;
  if (
    typeof port !== "number" ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new TypeError("minecraft connection.port must be an integer 1..65535");
  }
  let observerEnabled: boolean | undefined;
  if (record.observerEnabled !== undefined) {
    if (typeof record.observerEnabled !== "boolean") {
      throw new TypeError("minecraft connection.observerEnabled must be a boolean");
    }
    observerEnabled = record.observerEnabled;
  }
  let observerHost: string | undefined;
  if (record.observerHost !== undefined) {
    observerHost = nonEmptyString(record.observerHost, "observerHost");
    if (!isLoopbackHost(observerHost)) {
      throw new TypeError(
        "minecraft connection.observerHost must be a loopback address (127.0.0.1, localhost, or ::1)"
      );
    }
  }
  let observerPort: number | undefined;
  if (record.observerPort !== undefined) {
    const rawPort = record.observerPort;
    if (
      typeof rawPort !== "number" ||
      !Number.isSafeInteger(rawPort) ||
      rawPort < 1 ||
      rawPort > 65_535
    ) {
      throw new TypeError(
        "minecraft connection.observerPort must be an integer 1..65535"
      );
    }
    observerPort = rawPort;
  }
  return {
    host: nonEmptyString(record.host, "host"),
    port,
    username: nonEmptyString(record.username, "username"),
    version: nonEmptyString(record.version, "version"),
    ...(observerEnabled === undefined ? {} : { observerEnabled }),
    ...(observerHost === undefined ? {} : { observerHost }),
    ...(observerPort === undefined ? {} : { observerPort }),
  };
}

/**
 * Opt-in visibility sampler. Omitting this field keeps the production path
 * disabled; enabling it requires the spatial backend.
 */
export interface MinecraftVisibilityModuleOptions {
  readonly scan?: Partial<MinecraftVisibilityLimits>;
  readonly schedule?: Partial<MinecraftVisibilityScheduleConfig>;
  /** Total observations admitted to one spatial write. Defaults to 512. */
  readonly writeBatchSize?: number;
  /** Air updates admitted before surfaces. Defaults to 256. */
  readonly maxAirUpdates?: number;
  /** Test seam; production uses the event-loop timers. */
  readonly timers?: MinecraftVisibilitySchedulerTimers;
}

interface ResolvedVisibilityOptions {
  readonly limits: MinecraftVisibilityLimits;
  readonly schedule: MinecraftVisibilityScheduleConfig;
  readonly writeBatchSize: number;
  readonly maxAirUpdates: number;
  readonly timers: MinecraftVisibilitySchedulerTimers;
}

export interface MinecraftVisibilityLastScan {
  readonly trigger: MinecraftVisibilityScanTrigger;
  readonly status: MinecraftVisibilityScanResult["status"];
  readonly partialReason: MinecraftVisibilityScanResult["partialReason"];
  readonly discardReason: MinecraftVisibilityScanResult["discardReason"];
  readonly plannedRays: number;
  readonly completedRays: number;
  readonly surfaces: number;
  readonly air: number;
  readonly gaps: number;
  readonly diagnostics: number;
  readonly elapsedMs: number;
}

export interface MinecraftVisibilityHostDiagnostics {
  readonly enabled: boolean;
  readonly scheduler: MinecraftVisibilitySchedulerDiagnostics | null;
  readonly lastScan: MinecraftVisibilityLastScan | null;
  readonly lastIngest: MinecraftSpatialVisionIngestReport | null;
  readonly lastContext: {
    readonly ownerId: string;
    readonly dimension: string;
    readonly sourceEpoch: number;
    readonly environmentRevision: string;
  } | null;
  readonly skipped: number;
  readonly lastSkip: string | null;
  readonly lastCheckpoint: SpatialCheckpointResult | null;
  readonly lastClose: CloseResult | null;
  /** Most recent scan/ingest error; cleared by a successful ingest. */
  readonly lastError: string | null;
  /** Most recent checkpoint/close failure; never masked by a scan success. */
  readonly lastPersistenceError: string | null;
}

export interface MinecraftEntityPerceptionModuleOptions {
  readonly scan?: Partial<MinecraftEntityVisibilityConfig>;
  readonly schedule?: Partial<MinecraftVisibilityScheduleConfig>;
  /** How long a finished entity scan stays current. Defaults to 1000 ms. */
  readonly validityMs?: number;
}

export interface MinecraftSoundPerceptionModuleOptions {
  readonly buffer?: Partial<MinecraftSoundBufferConfig>;
}

interface ResolvedEntityOptions {
  readonly scan: MinecraftEntityVisibilityConfig;
  readonly schedule: MinecraftVisibilityScheduleConfig;
  readonly validityMs: number;
}

interface ResolvedSoundOptions {
  readonly buffer: MinecraftSoundBufferConfig;
}

export interface MinecraftPerceptionSummaryEntity {
  readonly name: string;
  readonly type: string | null;
  readonly entityId?: number;
  readonly position?: { readonly x: number; readonly y: number; readonly z: number };
  readonly item?: { readonly name: string; readonly count: number } | null;
  readonly leashedTo?: string;
  readonly distance: number;
  readonly distanceBand: MinecraftSoundDistanceBand;
  readonly bearingRadians: number;
  readonly sectorLabel: string | null;
  readonly observedAt: number;
  readonly ageMs: number;
}

export interface MinecraftPerceptionSummarySound {
  readonly kind: "named_sound" | "world_event";
  readonly source: "protocol_named_sound" | "protocol_world_event";
  readonly label: string;
  readonly category: MinecraftSoundCategory;
  readonly distance: number | null;
  readonly verticalDelta: number | null;
  readonly distanceBand: MinecraftSoundDistanceBand;
  readonly sectorLabel: string | null;
  readonly volume: number | null;
  readonly ageMs: number;
  readonly count: number;
}

export interface MinecraftPerceptionSummary {
  readonly enabled: boolean;
  readonly capturedAt: number;
  readonly entities: readonly MinecraftPerceptionSummaryEntity[];
  readonly sounds: readonly MinecraftPerceptionSummarySound[];
  readonly entityStatus:
    | "fresh"
    | "partial"
    | "stale"
    | "unavailable"
    | "scope_changed"
    | "disabled";
  readonly soundStatus: "fresh" | "empty" | "scope_changed" | "disabled";
  readonly diagnostics: readonly string[];
}

export interface MinecraftPerceptionDiagnostics {
  readonly entitiesEnabled: boolean;
  readonly soundEnabled: boolean;
  readonly entityScheduler: MinecraftVisibilitySchedulerDiagnostics | null;
  readonly lastEntityScan: {
    readonly status: MinecraftEntityVisibilityResult["status"];
    readonly partialReason: MinecraftEntityVisibilityResult["partialReason"];
    readonly discardReason: MinecraftEntityVisibilityResult["discardReason"];
    readonly considered: number;
    readonly tested: number;
    readonly rays: number;
    readonly ddaSteps: number;
    readonly seen: number;
    readonly elapsedMs: number;
  } | null;
  readonly entitySkipped: number;
  readonly lastEntitySkip: string | null;
  readonly lastEntityError: string | null;
  readonly sound: ReturnType<MinecraftSoundBuffer["readDiagnostics"]> | null;
  readonly lastSoundError: string | null;
}

export interface MinecraftAdapterModuleOptions {
  /** Transport seam; production uses the locked Mineflayer factory. */
  readonly createBot?: MinecraftBotFactory;
  readonly initializeTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly now?: () => number;
  /** Effect keys the adapter can strictly reserve and settle. */
  readonly effectLimits?: readonly AdapterEffectDeclaration[];
  readonly progressHistoryLimit?: number;
  readonly maxProgressSummaryBytes?: number;
  readonly containerFactStaleMs?: number;
  /**
   * Enables the optional L5.4 spatial backend. Disabling it moves `spatial`
   * to the unsupported list instead of fabricating the capability.
   */
  readonly spatial?: boolean;
  /**
   * Periodic SQLite checkpoint interval in milliseconds for persisting live
   * voxel/spatial updates to disk while connected. Defaults to 30_000 ms;
   * pass `0` to disable periodic checkpoints.
   */
  readonly spatialCheckpointIntervalMs?: number;
  /**
   * Periodic idle status snapshot interval in milliseconds so daylight/time
   * and weather facts in `self.status_summary` stay fresh when the bot stands
   * idle with no action or movement events. Defaults to 15_000 ms; pass `0`
   * to disable periodic idle status refreshes.
   */
  readonly idleStatusRefreshIntervalMs?: number;
  /** Optional SQLite snapshot capacity overrides for the spatial backend. */
  readonly spatialSnapshotLimits?: SnapshotLimits;
  /** Optional spatial memory factory seam for tests; production uses createMinecraftSpatialMemory. */
  readonly spatialFactory?: (
    config: CreateMinecraftSpatialMemoryOptions
  ) => MinecraftSpatialMemory;
  /**
   * Static spatial read window for the L5 spatial resource provider. The
   * provider is configured per Session and the current L5.4 provider has no
   * dynamic recenter, so a deployment should choose a window covering the
   * area it intends to expose. Defaults to a bounded window around the world
   * origin.
   */
  readonly spatialReadWindow?: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  /** Opt-in geometric visibility sampler; disabled when absent. */
  readonly visibility?: MinecraftVisibilityModuleOptions;
  /** Opt-in entity visibility sampling; disabled when absent. */
  readonly entities?: MinecraftEntityPerceptionModuleOptions;
  /** Opt-in short-lived protocol sound clues; disabled when absent. */
  readonly sound?: MinecraftSoundPerceptionModuleOptions;
  /**
   * Optional deployment-level read-only Mineflayer bot lifecycle hook.
   * Only invoked for Sessions that opt in with `connection.observerEnabled: true`.
   */
  readonly onBotLifecycle?: (event: MinecraftHostBotLifecycleEvent) => void;
  /**
   * Optional per-Host read-only observer bridge factory (e.g. CurioObserver).
   * Instantiated only for Sessions with `connection.observerEnabled: true` and
   * closed automatically when the Host shuts down.
   */
  readonly observerBridgeFactory?: MinecraftObserverBridgeFactory;
}

export interface MinecraftHostBotLifecycleEvent
  extends MinecraftBotLifecycleEvent {
  readonly hostEpoch: number;
  readonly sessionConnection: MinecraftModuleConnection;
  readonly worldIdentity: AdapterHostInput["worldIdentity"];
  readonly dataDir: string;
  readonly observer: MinecraftObserverConfig;
}

const GLOBAL_VISIBILITY_TIMERS: MinecraftVisibilitySchedulerTimers = {
  setTimeout: (run, delayMs) => {
    const timer = setTimeout(run, delayMs);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

function describeVisibilityError(error: unknown): string {
  return error instanceof Error
    ? `${error.name}: ${error.message}`.slice(0, 512)
    : String(error).slice(0, 512);
}

function formatEvidenceAge(ageMs: number): string {
  return `${(Math.max(0, ageMs) / 1_000).toFixed(1)}s`;
}

function formatEntityObservation(
  entity: MinecraftPerceptionSummaryEntity
): string {
  const direction = entity.sectorLabel ?? "direction unknown";
  if (entity.item != null || entity.name === "item" || entity.type === "item") {
    const name = entity.item == null ? "item" : `item:${entity.item.name} x${entity.item.count}`;
    const id = entity.entityId === undefined ? "" : ` (id=${entity.entityId})`;
    const position = entity.position;
    const cell = position === undefined
      ? ""
      : ` @(${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)})`;
    return `${name}${id}, ${direction}, ~${Math.round(entity.distance)}m (${entity.distanceBand} blocks)${cell}, ${formatEvidenceAge(entity.ageMs)} ago`;
  }
  const leash = entity.leashedTo === undefined ? "" : `, leashed_to=${entity.leashedTo}`;
  return `${entity.name} (${entity.type ?? "type unknown"}), ${direction}, ${entity.distanceBand} blocks${leash}, ${formatEvidenceAge(entity.ageMs)} ago`;
}

function toPerceptionSummarySound(
  clue: MinecraftSoundClue,
  now: number
): MinecraftPerceptionSummarySound {
  return Object.freeze({
    kind: clue.kind,
    source: clue.source,
    label: clue.label,
    category: clue.category,
    distance: clue.distance,
    verticalDelta: clue.verticalDelta,
    distanceBand: clue.distanceBand,
    sectorLabel: clue.sectorLabel,
    volume: clue.volume ?? null,
    ageMs: Math.max(0, now - clue.receivedAt),
    count: clue.count,
  });
}

const SALIENT_BLOCK_SOUND_PREFIXES = [
  "block.portal.",
  "block.end_portal.",
  "block.respawn_anchor.",
  "block.sculk_shrieker.",
  "block.sculk_sensor.",
  "block.bell.",
] as const;

function isLowSalienceSound(
  sound: Pick<
    MinecraftSoundClue,
    "kind" | "label" | "distance" | "verticalDelta" | "volume"
  >
): boolean {
  if (sound.kind !== "named_sound") {
    return false;
  }
  const bare = sound.label.startsWith("minecraft:")
    ? sound.label.slice("minecraft:".length)
    : sound.label;
  // Suppress routine UI, music, item, cave-ambient, and ordinary block
  // interaction clutter (e.g. chest open/close, door/fence clicks, footstep
  // blocks) while keeping salient hazard/landmark block sounds.
  if (
    bare.startsWith("ui.") ||
    bare.startsWith("music.") ||
    bare.startsWith("music_disc.") ||
    bare.startsWith("item.") ||
    bare === "ambient.cave" ||
    bare.startsWith("ambient.underwater.")
  ) {
    return true;
  }
  if (bare.startsWith("block.")) {
    if (SALIENT_BLOCK_SOUND_PREFIXES.some((prefix) => bare.startsWith(prefix))) {
      return false;
    }
    if (bare.startsWith("block.lava.")) {
      return sound.distance !== null && sound.distance > 8;
    }
    return true;
  }
  const absVertical =
    sound.verticalDelta === null ? null : Math.abs(sound.verticalDelta);
  const far = sound.distance !== null && sound.distance > 8;
  if (bare.endsWith(".step")) {
    if (absVertical !== null && absVertical >= 6) return true;
    if (sound.distance !== null && sound.distance > 12) return true;
    const volume = sound.volume ?? null;
    if (volume === null || volume > 0.25) {
      return false;
    }
    const verticallySeparated = absVertical !== null && absVertical >= 4;
    return far || verticallySeparated;
  }
  // Suppress deeply separated underground cave ambient mob noises that sit
  // behind thick rock layers while keeping nearby/same-level ambient cues.
  if (bare.endsWith(".ambient") || bare.endsWith(".ambient_water")) {
    if (absVertical !== null && absVertical >= 6) return true;
    if (absVertical !== null && absVertical >= 4 && sound.distance !== null && sound.distance >= 8) {
      return true;
    }
  }
  return false;
}

function formatSoundObservation(
  sound: MinecraftPerceptionSummarySound
): string {
  const direction = sound.sectorLabel ?? "direction unknown";
  const qualifiers: string[] = [sound.kind];
  if (sound.volume !== null && sound.volume <= 0.3) {
    qualifiers.push("faint");
  }
  qualifiers.push("sound only");
  const distanceLabel =
    sound.distance !== null
      ? `~${Math.round(sound.distance)}m (${sound.distanceBand} blocks)`
      : `${sound.distanceBand} blocks`;
  const verticalLabel =
    sound.verticalDelta !== null && Math.abs(sound.verticalDelta) >= 3
      ? `, ${Math.round(Math.abs(sound.verticalDelta))}m ${sound.verticalDelta < 0 ? "below" : "above"}`
      : "";
  return `${sound.label} (${qualifiers.join(", ")}), ${direction}, ${distanceLabel}${verticalLabel}, ${formatEvidenceAge(sound.ageMs)} ago, x${sound.count}`;
}

const DEFAULT_SPATIAL_MAX_RESIDENT_BYTES = 512 * 1024 * 1024;

function resolveVisibilityModuleOptions(
  input: MinecraftVisibilityModuleOptions | undefined
): ResolvedVisibilityOptions | undefined {
  if (input === undefined) return undefined;
  const limits = resolveVisibilityLimits(input.scan);
  const schedule = resolveVisibilitySchedule(input.schedule);
  const writeBatchSize = input.writeBatchSize ?? 512;
  if (
    !Number.isSafeInteger(writeBatchSize) ||
    writeBatchSize < 1 ||
    writeBatchSize > 512
  ) {
    throw new TypeError("visibility.writeBatchSize must be an integer 1..512");
  }
  const maxAirUpdates = input.maxAirUpdates ?? Math.min(256, writeBatchSize);
  if (
    !Number.isSafeInteger(maxAirUpdates) ||
    maxAirUpdates < 0 ||
    maxAirUpdates > writeBatchSize
  ) {
    throw new TypeError(
      "visibility.maxAirUpdates must be an integer 0..writeBatchSize"
    );
  }
  return Object.freeze({
    limits,
    schedule,
    writeBatchSize,
    maxAirUpdates,
    timers: input.timers ?? GLOBAL_VISIBILITY_TIMERS,
  });
}

const ENTITY_SCHEDULE: MinecraftVisibilityScheduleConfig = Object.freeze({
  translationThreshold: 1,
  angleThresholdDegrees: 12,
  coalesceWindowMs: 120,
  minScanIntervalMs: 250,
  idleRescanMs: 500,
});

function resolveEntityModuleOptions(
  input: MinecraftEntityPerceptionModuleOptions | undefined
): ResolvedEntityOptions | undefined {
  if (input === undefined) return undefined;
  const validityMs = input.validityMs ?? 1_000;
  if (
    !Number.isSafeInteger(validityMs) ||
    validityMs < 1 ||
    validityMs > 60_000
  ) {
    throw new TypeError(
      "entities.validityMs must be an integer 1..60000"
    );
  }
  return Object.freeze({
    scan: resolveEntityVisibilityConfig(input.scan),
    schedule: resolveVisibilitySchedule({ ...ENTITY_SCHEDULE, ...input.schedule }),
    validityMs,
  });
}

function resolveSoundModuleOptions(
  input: MinecraftSoundPerceptionModuleOptions | undefined
): ResolvedSoundOptions | undefined {
  if (input === undefined) return undefined;
  return Object.freeze({ buffer: resolveSoundBufferConfig(input.buffer) });
}

/**
 * Default spatial read windows. Before a pose exists the window keeps its
 * absolute world bounds; once feet are observed, the default relative window
 * is vertically symmetric around feet so read-window midpoint ranking does not
 * bias toward the surface when the agent is underground.
 */
const DEFAULT_SPATIAL_READ_WINDOW = {
  min: [-16, -64, -16] as const,
  max: [16, 128, 16] as const,
};

const DEFAULT_RELATIVE_SPATIAL_READ_WINDOW = {
  min: [-16, -24, -16] as const,
  max: [16, 24, 16] as const,
};

type SpatialFeet = { readonly x: number; readonly y: number; readonly z: number };

/**
 * Anchors are keyed by the trusted environment identity (source epoch, world
 * and generation), never shared across Sessions or owners. A stale entry is
 * removed when its host shuts down.
 */
function spatialAnchorKey(environment: {
  readonly sourceId: string;
  readonly sourceEpoch: string;
  readonly worldId: string;
  readonly generation: string;
}): string {
  return [
    environment.sourceId,
    environment.sourceEpoch,
    environment.worldId,
    environment.generation,
  ].join("\u0000");
}

function spatialWindowBounds(
  window: { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] },
  feet: SpatialFeet | null,
  frameRef: ReturnType<typeof spatialFrameRef>
) {
  if (feet === null) {
    return {
      kind: "bounds-3d" as const,
      frameRef,
      min: [...window.min] as [number, number, number],
      max: [...window.max] as [number, number, number],
    };
  }
  return {
    kind: "bounds-3d" as const,
    frameRef,
    min: [
      Math.floor(feet.x + window.min[0]),
      Math.floor(feet.y + window.min[1]),
      Math.floor(feet.z + window.min[2]),
    ] as [number, number, number],
    max: [
      Math.ceil(feet.x + window.max[0]),
      Math.ceil(feet.y + window.max[1]),
      Math.ceil(feet.z + window.max[2]),
    ] as [number, number, number],
  };
}

function spatialFrameRef() {
  return {
    providerId: MINECRAFT_SPATIAL_PROVIDER_ID,
    resourceType: "spatial-frame",
    resourceId: MINECRAFT_SPATIAL_FRAME_ID,
    revision: MINECRAFT_SPATIAL_FRAME_REVISION,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function templateFor(
  templates: readonly MinecraftBaseTemplate[],
  identity: BaseSkillImplementation["identity"]
): MinecraftBaseTemplate {
  const template = templates.find(
    (candidate) =>
      candidate.bindingKey === identity.bindingKey &&
      candidate.implementationId === identity.implementationId &&
      candidate.implementationVersion === identity.implementationVersion
  );
  if (template === undefined) {
    throw new TypeError(
      `no builtin template matches base implementation ${identity.bindingKey}`
    );
  }
  return template;
}

/**
 * Binds the trusted L6 catalog to the adapter's builtin behavior. The
 * catalog's five identity fields are preserved verbatim; only behavior is
 * supplied locally.
 */
function bindImplementations(
  entries: readonly BaseSkillImplementation[],
  templates: readonly MinecraftBaseTemplate[],
  onSettled?: (receipt?: MinecraftActionResult) => void | Promise<void>
): readonly MinecraftBaseActionImplementation[] {
  return entries.map((entry) => {
    const template = templateFor(templates, entry.identity);
    return {
      identity: entry.identity,
      ...(template.readOnly === true ? { readOnly: true } : {}),
      ...(template.declareEffects === undefined
        ? {}
        : { declareEffects: template.declareEffects }),
      ...(template.validateInputs === undefined
        ? {}
        : { validateInputs: template.validateInputs }),
      async invoke(request) {
        let outcome: MinecraftBaseActionOutcome | undefined;
        try {
          outcome = await template.invoke(request);
          return outcome;
        } finally {
          await onSettled?.(outcome?.receipt);
        }
      },
    };
  });
}

/** Builds a stable action view that follows the current owner. */
function lazyActionPort(read: () => MinecraftActionPort): MinecraftActionPort {
  return new Proxy({} as MinecraftActionPort, {
    get(_target, property) {
      const port = read();
      const value = Reflect.get(port, property) as unknown;
      return typeof value === "function" ? value.bind(port) : value;
    },
  });
}

function rawEventType(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const facts = (raw as { facts?: unknown }).facts;
  if (typeof facts !== "object" || facts === null) return null;
  const type = (facts as { type?: unknown }).type;
  return typeof type === "string" ? type : null;
}

export interface MinecraftAdapterHost extends GameAdapterHost {
  /** Synchronous remembered stance cells for a dimension with ready spatial memory. */
  readVisitedSpatialCells(spaceId?: string): readonly (readonly [number, number, number])[];
  /** Bounded line-of-sight evidence for a live blueprint region. */
  observeSpatialRegion(
    bounds: SpatialBlueprintBounds,
    signal?: AbortSignal
  ): Promise<readonly SpatialBlueprintObservedCell[]>;
  /** Replaces a terminal owner; the source object and its listeners persist. */
  reconnect(): Promise<void>;
  readonly hostEpoch: number;
  /** Visibility scheduling, last scan/ingest and persistence diagnostics. */
  readVisibilityDiagnostics(): MinecraftVisibilityHostDiagnostics;
  /** Bounded current entities/sounds for composition's Run signals. */
  readPerceptionSummary(): MinecraftPerceptionSummary;
  /** Fresh, in-scope entity and sound evidence for one Run. */
  readRunObservations(): readonly AdapterRunObservation[];
  /** Observed Minecraft milestone and advancement progress facts. */
  readProgression(): MinecraftProgressionSummary;
  /** Entity scan and sound buffer diagnostics. */
  readPerceptionDiagnostics(): MinecraftPerceptionDiagnostics;
  /** Resolved per-Session read-only observer settings from connection config. */
  readObserverConfig(): MinecraftObserverConfig;
  /** Read-only nearest open-sky surface spot around the bot (overworld only). */
  readSurfaceSpot(options?: {
    readonly maxRadius?: number;
  }): MinecraftSurfaceSpot | null;
}

type SnapshotMode = "light" | "full";
const HURT_PHYSICS_GRACE_MS = 250;
const HURT_SNAPSHOT_DELAY_MS = 220;
const HURT_IMMEDIATE_SNAPSHOT_MIN_INTERVAL_MS = 100;
const LIGHT_CONTAINER_REFRESH_MS = 2_000;

const DEFAULT_SPATIAL_CHECKPOINT_INTERVAL_MS = 30_000;
const DEFAULT_IDLE_STATUS_REFRESH_INTERVAL_MS = 15_000;

const DEFAULT_MC_1_20_1_DAMAGE_TYPES: readonly string[] = Object.freeze([
  "arrow", "bad_respawn_point", "cactus", "cramming", "dragon_breath", "drown",
  "dry_out", "explosion", "fall", "falling_anvil", "falling_block",
  "falling_stalactite", "fireball", "fireworks", "fly_into_wall", "freeze",
  "generic", "generic_kill", "hot_floor", "in_fire", "in_wall",
  "indirect_magic", "lava", "lightning_bolt", "magic", "mob_attack",
  "mob_attack_no_aggro", "mob_projectile", "on_fire", "out_of_world",
  "outside_border", "player_attack", "player_explosion", "sonic_boom",
  "stalagmite", "starve", "sting", "sweet_berry_bush", "thorns", "thrown",
  "trident", "unattributed_fireball", "wither", "wither_skull",
]);

const HURT_ANIMATION_WINDOW_MS = 400;

const NON_DIRECTIONAL_DAMAGE_TYPES: ReadonlySet<string> = new Set([
  "cactus",
  "cramming",
  "drown",
  "dry_out",
  "fall",
  "fly_into_wall",
  "freeze",
  "hot_floor",
  "in_fire",
  "in_wall",
  "indirect_magic",
  "lava",
  "magic",
  "on_fire",
  "out_of_world",
  "outside_border",
  "poison",
  "stalagmite",
  "starve",
  "suffocate",
  "sweet_berry_bush",
  "wither",
]);

type FiniteVec3 = { readonly x: number; readonly y: number; readonly z: number };

function isNonDirectionalDamageType(damageType: string | null | undefined): boolean {
  if (typeof damageType !== "string" || damageType.length === 0) return false;
  return NON_DIRECTIONAL_DAMAGE_TYPES.has(damageType.replace(/^minecraft:/, ""));
}

function readFiniteVec3(value: unknown): FiniteVec3 | null {
  if (typeof value !== "object" || value === null) return null;
  const rec = value as { x?: unknown; y?: unknown; z?: unknown };
  if (
    typeof rec.x === "number" &&
    Number.isFinite(rec.x) &&
    typeof rec.y === "number" &&
    Number.isFinite(rec.y) &&
    typeof rec.z === "number" &&
    Number.isFinite(rec.z)
  ) {
    return { x: rec.x, y: rec.y, z: rec.z };
  }
  return null;
}

function compassFromDelta(dx: number, dz: number): DamageDirection | null {
  if (!Number.isFinite(dx) || !Number.isFinite(dz) || Math.hypot(dx, dz) < 0.05) {
    return null;
  }
  return compassLabelFromBearing(Math.atan2(-dx, -dz)) as DamageDirection | null;
}

/**
 * Converts MC 1.19.4+ `hurt_animation.yaw` (degrees relative to vanilla yRot,
 * `atan2(dz, dx) * 180/PI - yRot`) and Mineflayer `bot.entity.yaw` (radians,
 * 0 = North/-Z, +PI/2 = West/-X) into an 8-way world compass direction pointing
 * toward the incoming attack source.
 */
function compassFromHurtAnimationYaw(
  hurtDirDeg: number,
  botYawRad: number
): DamageDirection | null {
  if (!Number.isFinite(hurtDirDeg) || !Number.isFinite(botYawRad)) return null;
  const vanillaYRotDeg = 180 - (botYawRad * 180) / Math.PI;
  const worldAtan2Rad = ((hurtDirDeg + vanillaYRotDeg) * Math.PI) / 180;
  return compassFromDelta(Math.cos(worldAtan2Rad), Math.sin(worldAtan2Rad));
}

function resolveIncomingDamageDirection(input: {
  readonly damageType: string | null;
  readonly selfPosition: FiniteVec3 | null;
  readonly causePosition: FiniteVec3 | null;
  readonly directPosition: FiniteVec3 | null;
  readonly directVelocity: FiniteVec3 | null;
  readonly packetSourcePosition: FiniteVec3 | null;
  readonly hurtAnimationDirection: DamageDirection | null;
}): {
  readonly incomingDirection: DamageDirection | null;
  readonly incomingVerticalDelta: number | null;
  readonly sourceDistance: number | null;
  readonly directionSource: DamageDirectionSource | null;
  readonly sourcePosition: FiniteVec3 | null;
} {
  const empty = {
    incomingDirection: null,
    incomingVerticalDelta: null,
    sourceDistance: null,
    directionSource: null,
    sourcePosition: null,
  };
  if (isNonDirectionalDamageType(input.damageType)) {
    return empty;
  }
  const selfPos = input.selfPosition;
  // 1. Attacker entity position (highest precision: compass + distance + vertical delta).
  if (selfPos !== null && input.causePosition !== null) {
    const dx = input.causePosition.x - selfPos.x;
    const dy = input.causePosition.y - selfPos.y;
    const dz = input.causePosition.z - selfPos.z;
    if (Math.hypot(dx, dz) >= 0.25) {
      const dir = compassFromDelta(dx, dz);
      if (dir !== null) {
        const roundedDy = Math.round(dy);
        return {
          incomingDirection: dir,
          incomingVerticalDelta: roundedDy === 0 ? 0 : roundedDy,
          sourceDistance: Math.round(Math.hypot(dx, dy, dz) * 10) / 10,
          directionSource: "attacker_entity",
          sourcePosition: input.causePosition,
        };
      }
    }
  }
  // 2. Projectile velocity reversed (or projectile position offset if stationary).
  if (input.directVelocity !== null && Math.hypot(input.directVelocity.x, input.directVelocity.z) > 0.05) {
    const dir = compassFromDelta(-input.directVelocity.x, -input.directVelocity.z);
    if (dir !== null) {
      return {
        incomingDirection: dir,
        incomingVerticalDelta: null,
        sourceDistance: null,
        directionSource: "projectile_trajectory",
        sourcePosition: null,
      };
    }
  }
  if (selfPos !== null && input.directPosition !== null) {
    const dx = input.directPosition.x - selfPos.x;
    const dz = input.directPosition.z - selfPos.z;
    if (Math.hypot(dx, dz) >= 0.25) {
      const dir = compassFromDelta(dx, dz);
      if (dir !== null) {
        return {
          incomingDirection: dir,
          incomingVerticalDelta: null,
          sourceDistance: null,
          directionSource: "projectile_trajectory",
          sourcePosition: null,
        };
      }
    }
  }
  // 3. Server-supplied damage_event.sourcePosition.
  if (selfPos !== null && input.packetSourcePosition !== null) {
    const dx = input.packetSourcePosition.x - selfPos.x;
    const dy = input.packetSourcePosition.y - selfPos.y;
    const dz = input.packetSourcePosition.z - selfPos.z;
    if (Math.hypot(dx, dz) >= 0.25) {
      const dir = compassFromDelta(dx, dz);
      if (dir !== null) {
        const roundedDy = Math.round(dy);
        return {
          incomingDirection: dir,
          incomingVerticalDelta: roundedDy === 0 ? 0 : roundedDy,
          sourceDistance: Math.round(Math.hypot(dx, dy, dz) * 10) / 10,
          directionSource: "damage_position",
          sourcePosition: input.packetSourcePosition,
        };
      }
    }
  }
  // 4. Fallback: hurt_animation packet yaw (horizontal compass only).
  if (input.hurtAnimationDirection !== null) {
    return {
      incomingDirection: input.hurtAnimationDirection,
      incomingVerticalDelta: null,
      sourceDistance: null,
      directionSource: "hurt_animation_yaw",
      sourcePosition: null,
    };
  }
  return empty;
}

class Host implements MinecraftAdapterHost {
  readonly eventSource: {
    readonly source: GameEventSource;
    createNormalizer(sessionId: string): GameEventNormalizer;
  };
  private readonly input: AdapterHostInput;
  private readonly connection: MinecraftModuleConnection;
  private readonly options: MinecraftAdapterModuleOptions;
  private readonly visibilityOptions: ResolvedVisibilityOptions | undefined;
  private readonly entityOptions: ResolvedEntityOptions | undefined;
  private readonly soundOptions: ResolvedSoundOptions | undefined;
  private readonly spatialAnchors: Map<string, SpatialFeet>;
  private readonly spatialCheckpointIntervalMs: number;
  private readonly idleStatusRefreshIntervalMs: number;
  private spatialFeet: SpatialFeet | null = null;
  private spatialKeys: string[] = [];
  private lastSpatialCorridorCell: string | null = null;
  private spatialCheckpointTimer: ReturnType<typeof setInterval> | null = null;
  private idleStatusRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSnapshotPublishedAt = 0;
  private spatialCheckpointInFlight: Promise<void> | null = null;
  private readonly syncedSpatialContainerFacts = new Map<string, number>();
  private readonly syncedWorldContainerFacts = new Map<string, number>();
  private readonly publishedObservationSignatures = new Map<string, string>();
  private trackedExplosionCraters: readonly TrackedExplosionCrater[] = [];
  private explosionCratersLoaded = false;
  private readonly clock: () => number;
  private spatial: MinecraftSpatialMemory | undefined;
  private readonly source: GameEventSource;
  private readonly listeners = new Set<(raw: unknown) => void>();
  private readonly observationListeners = new Set<
    (batch: WorldObservationBatch) => void
  >();
  private readonly progression = new MinecraftProgressionTracker();
  private owner: MinecraftAdapter;
  private unsubscribeOwner: (() => void) | null = null;
  private initializeAttempt: Promise<void> | null = null;
  private health: AdapterHealth;
  private closed = false;
  private connected = false;
  private leaseCount = 0;
  private spatialReady = false;
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotDueAt: number | null = null;
  private snapshotWaitsForHurt = false;
  private pendingSnapshotMode: SnapshotMode | null = null;
  private lastFullSnapshotAt = 0;
  private lastContainerRefreshAt = -Infinity;
  private hurtPhysicsUntil = 0;
  private lastImmediateHurtSnapshotAt = -Infinity;
  private currentEpoch = 0;
  private visibilityScheduler: MinecraftVisibilityScheduler | null = null;
  private horizonScheduler: MinecraftVisibilityScheduler | null = null;
  private readonly horizonConfig: MinecraftHorizonScanConfig = resolveHorizonScanConfig();
  private entityScheduler: MinecraftVisibilityScheduler | null = null;
  private perceptionWorker: PerceptionWorkerHost | null = null;
  private soundBuffer: MinecraftSoundBuffer | null = null;
  private readonly perceptionUnsubscribers: (() => void)[] = [];
  private visibilityTask: Promise<void> = Promise.resolve();
  private lastVisibilityScan: MinecraftVisibilityLastScan | null = null;
  private lastVisibilityIngest: MinecraftSpatialVisionIngestReport | null = null;
  private lastVisibilityCheckpoint: SpatialCheckpointResult | null = null;
  private lastVisibilityClose: CloseResult | null = null;
  private lastVisibilityError: string | null = null;
  private lastVisibilityPersistenceError: string | null = null;
  private lastLoggedPersistenceError: string | null = null;
  private readonly lastLoggedSpatialIngestError = new Map<
    "snapshot" | "dimension_changed",
    string
  >();
  private spatialSnapshotIngestSeq = 0;
  private lastVisibilityContext: MinecraftVisibilityHostDiagnostics["lastContext"] =
    null;
  private visibilitySkipped = 0;
  private lastVisibilitySkip: string | null = null;
  private latestEntities:
    | {
        readonly result: MinecraftEntityVisibilityResult;
        readonly scope: MinecraftVisibilityScope;
        readonly capturedAt: number;
      }
    | null = null;
  private latestHorizon:
    | {
        readonly result: MinecraftHorizonScanResult;
        readonly scope: MinecraftVisibilityScope;
        readonly capturedAt: number;
      }
    | null = null;
  private lastEntityScan: MinecraftPerceptionDiagnostics["lastEntityScan"] =
    null;
  private entitySkipped = 0;
  private lastEntitySkip: string | null = null;
  private lastEntityError: string | null = null;
  private lastSoundError: string | null = null;
  private soundScopeKey: string | null = null;
  private observerBridge: MinecraftObserverBridge | null = null;
  private damageTypeById = new Map<number, string>();
  private lastDamageContext: {
    readonly at: number;
    readonly damageType: string | null;
    readonly sourceEntityId: string | null;
    readonly sourceName: string | null;
    readonly directSourceName: string | null;
    readonly sourcePosition: { readonly x: number; readonly y: number; readonly z: number } | null;
    readonly incomingDirection: DamageDirection | null;
    readonly incomingVerticalDelta: number | null;
    readonly sourceDistance: number | null;
    readonly directionSource: DamageDirectionSource | null;
  } | null = null;
  private lastHurtAnimation: {
    readonly at: number;
    readonly direction: DamageDirection;
  } | null = null;
  private detachDamageListeners: (() => void) | null = null;

  constructor(
    input: AdapterHostInput,
    connection: MinecraftModuleConnection,
    options: MinecraftAdapterModuleOptions,
    visibility: ResolvedVisibilityOptions | undefined,
    entities: ResolvedEntityOptions | undefined,
    sound: ResolvedSoundOptions | undefined,
    spatialAnchors: Map<string, SpatialFeet>
  ) {
    this.input = input;
    this.connection = connection;
    this.options = options;
    this.visibilityOptions = visibility;
    this.entityOptions = entities;
    this.soundOptions = sound;
    this.spatialAnchors = spatialAnchors;
    const checkpointMs =
      options.spatialCheckpointIntervalMs ?? DEFAULT_SPATIAL_CHECKPOINT_INTERVAL_MS;
    if (
      typeof checkpointMs !== "number" ||
      !Number.isFinite(checkpointMs) ||
      checkpointMs < 0
    ) {
      throw new TypeError(
        "spatialCheckpointIntervalMs must be a finite non-negative number"
      );
    }
    this.spatialCheckpointIntervalMs = checkpointMs;
    const idleRefreshMs =
      options.idleStatusRefreshIntervalMs ?? DEFAULT_IDLE_STATUS_REFRESH_INTERVAL_MS;
    if (
      typeof idleRefreshMs !== "number" ||
      !Number.isFinite(idleRefreshMs) ||
      idleRefreshMs < 0
    ) {
      throw new TypeError(
        "idleStatusRefreshIntervalMs must be a finite non-negative number"
      );
    }
    this.idleStatusRefreshIntervalMs = idleRefreshMs;
    this.clock = input.clock ?? options.now ?? Date.now;
    this.health = { state: "connecting", since: this.clock() };
    const host = this;
    this.source = {
      // Must match the adapter's own source id: normalized signals carry it.
      id: MINECRAFT_ADAPTER_ID,
      get capabilities(): GameEventSourceCapabilities {
        return {
          // Must equal the epoch stamped on the owner's raw signals; Core
          // drops any signal whose epoch differs from this advertised value.
          sourceEpoch:
            host.owner.eventSource.capabilities?.sourceEpoch ??
            String(host.currentEpoch),
          supportsReplay: false,
        };
      },
      async subscribe(listener) {
        host.listeners.add(listener);
        return () => {
          host.listeners.delete(listener);
        };
      },
    };
    this.eventSource = {
      source: this.source,
      createNormalizer(sessionId) {
        const normalizer: GameEventNormalizer = {
          normalize(raw) {
            return host.owner.createEventNormalizer(sessionId).normalize(raw);
          },
        };
        return normalizer;
      },
    };
    this.owner = this.buildOwner();
    this.spatial = this.createSpatial(this.owner);
    if (visibility !== undefined) {
      this.visibilityScheduler = new MinecraftVisibilityScheduler({
        config: visibility.schedule,
        // Rate limiting and idle timing use a monotonic clock; evidence
        // timestamps keep the Host's observation clock.
        now: () => performance.now(),
        timers: visibility.timers,
        readPose: () =>
          readMinecraftVisibilitySeam(this.owner)?.readPose() ?? null,
        scan: (trigger, signal) => this.runVisibilityScan(trigger, signal),
        onError: (error) => {
          this.lastVisibilityError = describeVisibilityError(error);
        },
      });
      this.horizonScheduler = new MinecraftVisibilityScheduler({
        config: resolveVisibilitySchedule({
          translationThreshold: 20,
          angleThresholdDegrees: 180,
          coalesceWindowMs: 500,
          minScanIntervalMs: 15_000,
          idleRescanMs: 120_000,
        }),
        now: () => performance.now(),
        timers: visibility.timers,
        readPose: () =>
          readMinecraftVisibilitySeam(this.owner)?.readPose() ?? null,
        scan: (trigger, signal) => this.runHorizonScan(trigger, signal),
        onError: () => {
          // Best-effort far-sight horizon scan; must never disrupt primary visibility.
        },
      });
    }
    if (entities !== undefined) {
      this.entityScheduler = new MinecraftVisibilityScheduler({
        config: entities.schedule,
        now: () => performance.now(),
        timers: visibility?.timers ?? GLOBAL_VISIBILITY_TIMERS,
        readPose: () =>
          readMinecraftVisibilitySeam(this.owner)?.readPose() ?? null,
        scan: (trigger, signal) => this.runEntityScan(trigger, signal),
        onError: (error) => {
          this.lastEntityError = describeVisibilityError(error);
        },
      });
    }
    if (sound !== undefined) {
      this.soundBuffer = new MinecraftSoundBuffer({
        config: sound.buffer,
        now: this.clock,
      });
    }
    this.attachPerceptionSignals();
  }

  private attachPerceptionSignals(): void {
    for (const unsubscribe of this.perceptionUnsubscribers) {
      try {
        unsubscribe();
      } catch {
        // Detaching a signal must not prevent the owner from being replaced.
      }
    }
    this.perceptionUnsubscribers.length = 0;
    const seam = readMinecraftVisibilitySeam(this.owner);
    if (seam === undefined) return;
    if (this.visibilityScheduler !== null) {
      this.perceptionUnsubscribers.push(
        seam.subscribePose(() => this.visibilityScheduler?.notifyPose())
      );
    }
    if (this.horizonScheduler !== null) {
      this.perceptionUnsubscribers.push(
        seam.subscribePose(() => this.horizonScheduler?.notifyPose())
      );
    }
    if (this.entityScheduler !== null) {
      this.perceptionUnsubscribers.push(
        seam.subscribePose(() => this.entityScheduler?.notifyPose())
      );
    }
    if (this.soundBuffer !== null) {
      this.perceptionUnsubscribers.push(
        seam.subscribeSound((signal) => this.onSoundSignal(signal))
      );
    }
  }

  get hostEpoch(): number {
    return this.currentEpoch;
  }

  readObserverConfig(): MinecraftObserverConfig {
    return {
      enabled: this.connection.observerEnabled === true,
      host: this.connection.observerHost ?? DEFAULT_OBSERVER_HOST,
      ...(this.connection.observerPort === undefined
        ? {}
        : { port: this.connection.observerPort }),
    };
  }

  readSurfaceSpot(options?: {
    readonly maxRadius?: number;
  }): MinecraftSurfaceSpot | null {
    return this.owner.readSurfaceSpot(options);
  }

  get spatialFacts(): SpatialFactsPort | undefined {
    return this.spatial;
  }

  async observeSpatialRegion(
    bounds: SpatialBlueprintBounds,
    signal?: AbortSignal
  ): Promise<readonly SpatialBlueprintObservedCell[]> {
    const owner = this.owner;
    const stopped = () => this.closed || !this.connected || this.owner !== owner || signal?.aborted === true;
    if (stopped()) return [];
    const snapshot = owner.captureSnapshot({ includeNotableBlocks: false });
    if (snapshot.onlineState !== "online") return [];
    const feet = feetOf(snapshot);
    const eye = finiteVec3(jsonValue(snapshot, "self.eye_position", "minecraft.vec3.v1")) ??
      (feet === null ? null : { ...feet, y: feet.y + 1.62 });
    if (eye === null) return [];

    const minX = Math.max(Math.trunc(bounds.min.x), Math.floor(eye.x - 24));
    const minY = Math.max(Math.trunc(bounds.min.y), Math.floor(eye.y - 24));
    const minZ = Math.max(Math.trunc(bounds.min.z), Math.floor(eye.z - 24));
    const maxX = Math.min(Math.trunc(bounds.max.x), Math.ceil(eye.x + 24));
    const maxY = Math.min(Math.trunc(bounds.max.y), Math.ceil(eye.y + 24));
    const maxZ = Math.min(Math.trunc(bounds.max.z), Math.ceil(eye.z + 24));
    if (minX > maxX || minY > maxY || minZ > maxZ) return [];

    const candidates: { position: MinecraftBlockPosition; distanceSquared: number }[] = [];
    for (let x = minX; x <= maxX; x += 1) {
      for (let y = minY; y <= maxY; y += 1) {
        for (let z = minZ; z <= maxZ; z += 1) {
          const distanceSquared = (x + 0.5 - eye.x) ** 2 + (y + 0.5 - eye.y) ** 2 + (z + 0.5 - eye.z) ** 2;
          if (distanceSquared <= 24.5 ** 2) candidates.push({ position: { x, y, z }, distanceSquared });
        }
      }
    }
    if (candidates.length > 4_096) {
      candidates.sort((a, b) => a.distanceSquared - b.distanceSquared);
      candidates.length = 4_096;
    }
    const positions = candidates.map(({ position }) => position);
    const cache = new Map<string, MinecraftBlockReadFact | undefined>();
    for (let offset = 0; offset < positions.length; offset += MAX_BLOCK_READS) {
      if (stopped()) return [];
      for (const fact of owner.readBlocks(positions.slice(offset, offset + MAX_BLOCK_READS)).facts) {
        cache.set(cellKey(fact.position), fact);
      }
    }
    if (stopped()) return [];
    const readFact = (x: number, y: number, z: number) => {
      const key = cellKey({ x, y, z });
      if (!cache.has(key)) cache.set(key, owner.readBlocks([{ x, y, z }]).facts[0]);
      const fact = cache.get(key);
      return fact?.status === "observed" ? fact : undefined;
    };
    const readName = (x: number, y: number, z: number) => readFact(x, y, z)?.block ?? null;
    const readProperties = (x: number, y: number, z: number) => readFact(x, y, z)?.properties ?? null;
    const eyeCell = { x: Math.floor(eye.x), y: Math.floor(eye.y), z: Math.floor(eye.z) };
    const eyeName = readName(eyeCell.x, eyeCell.y, eyeCell.z);
    if (eyeName === null) return [];
    const eyeOpaque = isOpaqueOcclusionBlock(eyeName, () => readProperties(eyeCell.x, eyeCell.y, eyeCell.z));

    const observed: SpatialBlueprintObservedCell[] = [];
    const verifiedPositions: MinecraftBlockPosition[] = [];
    for (const pos of positions) {
      const fact = cache.get(cellKey(pos));
      if (
        fact?.status !== "observed" ||
        fact.block === null ||
        (eyeOpaque && !sameCell(eyeCell, pos)) ||
        !isBlockVisuallyObserved(readName, eye, pos, readProperties)
      ) {
        continue;
      }
      const empty = AIR_BLOCKS.has(fact.block);
      const properties = !empty && fact.properties != null
        ? Object.entries(fact.properties).filter((entry): entry is [string, string | number | boolean] => {
          const [, value] = entry;
          return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
        })
        : [];
      observed.push(Object.freeze({
        ...pos,
        status: "observed" as const,
        actual: empty ? "empty" : fact.block,
        empty,
        ...(properties.length > 0 ? { properties: Object.freeze(Object.fromEntries(properties)) } : {}),
      }));
      verifiedPositions.push(pos);
    }

    const spatial = this.spatial;
    if (spatial !== undefined && this.spatialReady) {
      const samples = [];
      // Capture each chunk at the verified pose before yielding to SQLite I/O.
      for (let offset = 0; offset < verifiedPositions.length; offset += 128) {
        if (stopped()) return [];
        try {
          samples.push(owner.captureSnapshot({
            includeNotableBlocks: false,
            verifiedViewCells: verifiedPositions.slice(offset, offset + 128),
          }));
        } catch {
          // A failed sample does not invalidate the other live observations.
        }
      }
      for (const sample of samples) {
        if (stopped()) return [];
        try {
          await spatial.ingestSnapshot(sample);
        } catch {
          // The live result is available even when spatial ingestion fails.
        }
      }
    }
    return stopped() ? [] : observed;
  }

  /**
   * The adapter-owned scope and binding composition must echo for P7 reads.
   * Both are captured together so the spatial owner's session token and
   * numeric epoch cannot be paired across a rotation.
   */
  readSpatialIdentity(spaceId: string): AdapterSpatialIdentity | undefined {
    if (this.spatial === undefined) return undefined;
    return {
      scope: this.spatial.createScope(spaceId),
      binding: this.spatial.createWorldBinding(),
    };
  }

  readVisitedSpatialCells(spaceId?: string): readonly (readonly [number, number, number])[] {
    if (!this.spatialReady) return [];
    return this.spatial?.readVisitedSpatialCells(spaceId) ?? [];
  }

  private explosionCratersPath(): string | null {
    return this.input.dataDir ? join(this.input.dataDir, "explosion-craters.json") : null;
  }

  private ensureExplosionCratersLoaded(): void {
    if (this.explosionCratersLoaded) return;
    this.explosionCratersLoaded = true;
    const craterPath = this.explosionCratersPath();
    if (craterPath !== null) {
      this.trackedExplosionCraters = loadExplosionCraters(craterPath);
    }
  }

  private createSpatial(
    owner: MinecraftAdapter
  ): MinecraftSpatialMemory | undefined {
    if (this.options.spatial === false) return undefined;
    const identity = owner.readEnvironmentIdentity();
    const createMemory = this.options.spatialFactory ?? createMinecraftSpatialMemory;
    return createMemory({
      databasePath: join(this.input.dataDir, "spatial.sqlite"),
      world: {
        worldId: this.input.worldIdentity.worldId,
        generation: this.input.worldIdentity.generation,
        worldKey: this.input.worldIdentity.worldKey,
        adapterWorldIdentity: identity.worldIdentity,
      },
      sourceEpoch: identity.sourceEpoch,
      environmentRevision: identity.environmentRevision,
      adapterOwnerId: identity.ownerId,
      readFootprints: () => owner.readFootprints(),
      residency: {
        maxResidentBytes: DEFAULT_SPATIAL_MAX_RESIDENT_BYTES,
      },
      ...(this.options.spatialSnapshotLimits === undefined
        ? {}
        : { snapshotLimits: this.options.spatialSnapshotLimits }),
    });
  }

  private buildOwner(): MinecraftAdapter {
    this.currentEpoch += 1;
    // The templates are created once over a lazy action view: behavior is
    // shared, while the owner that executes it may be replaced on reconnect.
    const actions = lazyActionPort(() => this.owner.actions);
    // Navigation and capabilities are owner-scoped and may depend on the
    // spatial backend created right after the owner; keep them lazy. This
    // closure is recreated with every owner, so its cache is owner-scoped.
    // Internal navigation and capability loops read self state frequently and
    // never consume the 8-block notable-block summary; skip that 3D DDA scan
    // by default so Mineflayer's 50ms physics loop stays responsive.
    const internalBody = (): MinecraftAdapter =>
      new Proxy(this.owner, {
        get: (target, prop, receiver) => {
          if (prop === "captureSnapshot") {
            return (options?: { readonly includeNotableBlocks?: boolean }) =>
              target.captureSnapshot({
                includeNotableBlocks: false,
                ...options,
              });
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    let navigationValue: MinecraftNavigation | undefined;
    const navigation = (): MinecraftNavigation | undefined => {
      if (navigationValue !== undefined) return navigationValue;
      const spatial = this.spatial;
      if (spatial === undefined) return undefined;
      navigationValue = createMinecraftNavigation({
        body: internalBody(),
        spatial,
        now: this.clock,
        continuousElevation: true,
        autoReconcileUnknown: true,
        reconcileUnknownAction: async ({ actionId, reason }) => {
          const snap = this.owner.captureSnapshot({ includeNotableBlocks: false });
          if (snap.onlineState !== "online") return null;
          const pos = snap.observations.find((o) => o.key === "self.position");
          if (pos === undefined || pos.status !== "observed") return null;
          if (reason === "release_unconfirmed") {
            const vel = snap.observations.find((o) => o.key === "self.velocity");
            const v =
              vel?.status === "observed" && vel.value?.type === "json"
                ? (vel.value.value as { x?: number; z?: number })
                : null;
            if (
              v === null ||
              typeof v.x !== "number" ||
              typeof v.z !== "number" ||
              Math.hypot(v.x, v.z) > 0.05
            ) {
              return null;
            }
          }
          return { actionId, resolution: "confirmed_stopped" };
        },
      });
      return navigationValue;
    };
    let capabilityValue: MinecraftCapabilities | undefined;
    const capabilities = (): MinecraftCapabilities | undefined => {
      if (capabilityValue !== undefined) return capabilityValue;
      const nav = navigation();
      capabilityValue = createMinecraftCapabilities({
        body: internalBody(),
        ...(nav === undefined ? {} : { navigation: nav }),
        ...(this.spatial === undefined ? {} : { spatial: this.spatial }),
        now: this.clock,
      });
      return capabilityValue;
    };
    const templates = createMinecraftBaseTemplates({
      actions,
      navigation,
      capabilities,
      environment: () => {
        const identity = this.owner.readEnvironmentIdentity();
        return {
          worldIdentity: identity.worldIdentity,
          worldGeneration: this.input.worldIdentity.generation,
          dimension: identity.dimension,
          sourceEpoch: identity.sourceEpoch,
          environmentRevision: identity.environmentRevision,
          ownerId: identity.ownerId,
        };
      },
      now: this.clock,
    });
    const implementations = bindImplementations(
      this.input.baseImplementations.entries,
      templates,
      async (receipt) => {
        if (
          receipt !== undefined &&
          this.spatial !== undefined &&
          this.spatialReady &&
          !this.closed
        ) {
          await this.spatial.ingestActionResult(receipt).catch(() => undefined);
        }
        if (this.connected && !this.closed) {
          this.scheduleSnapshot("full");
        }
      }
    );
    const adapter = createMinecraftAdapter(
      {
        host: this.connection.host,
        port: this.connection.port,
        username: this.connection.username,
        version: this.connection.version,
      },
      {
        ...(this.options.createBot === undefined
          ? {}
          : { createBot: this.options.createBot }),
        ...(this.options.initializeTimeoutMs === undefined
          ? {}
          : { initializeTimeoutMs: this.options.initializeTimeoutMs }),
        ...(this.options.closeTimeoutMs === undefined
          ? {}
          : { closeTimeoutMs: this.options.closeTimeoutMs }),
        now: this.clock,
        worldIdentity: this.input.worldIdentity.worldId,
        worldGeneration: this.input.worldIdentity.generation,
        operationLedger: {
          directory: join(this.input.dataDir, "operations"),
          ...(this.options.effectLimits === undefined
            ? {}
            : { effectLimits: this.options.effectLimits }),
          ...(this.options.progressHistoryLimit === undefined
            ? {}
            : { progressHistoryLimit: this.options.progressHistoryLimit }),
          ...(this.options.maxProgressSummaryBytes === undefined
            ? {}
            : {
                maxProgressSummaryBytes: this.options.maxProgressSummaryBytes,
              }),
        },
        baseImplementations: implementations,
        containerLedgerPath: join(this.input.dataDir, "container-ledger.json"),
        footprintLedgerPath: join(this.input.dataDir, "visited-footprints.json"),
        onMeasuredFootprint: (event) => {
          if (navigationValue?.readDiagnostics().active === true) return;
          this.spatial?.recordCorridorTransition?.({
            dim: event.dimension,
            position: event.position,
            observedAt: event.capturedAt,
            bidirectional: true,
            ...(event.isDoorway === undefined ? {} : { isDoorway: event.isDoorway }),
          });
        },
        ...(this.options.containerFactStaleMs === undefined
          ? {}
          : { containerFactStaleMs: this.options.containerFactStaleMs }),
        onBotLifecycle: (event: MinecraftBotLifecycleEvent) => {
          this.handleDamageBotLifecycle(event);
          if (
            this.connection.observerEnabled === true &&
            (this.options.onBotLifecycle !== undefined ||
              this.options.observerBridgeFactory !== undefined)
          ) {
            try {
              this.observerBridge?.onBotLifecycle(event);
            } catch {
              // Observer bridge failures must never affect the adapter.
            }
            if (this.options.onBotLifecycle !== undefined) {
              try {
                this.options.onBotLifecycle({
                  ...event,
                  hostEpoch: this.currentEpoch,
                  sessionConnection: this.connection,
                  worldIdentity: this.input.worldIdentity,
                  dataDir: this.input.dataDir,
                  observer: this.readObserverConfig(),
                });
              } catch {
                // Observer hook failures must never affect the adapter.
              }
            }
          }
        },
      }
    );
    this.owner = adapter;
    return adapter;
  }

  private populateDamageTypes(codec: unknown): void {
    if (typeof codec !== "object" || codec === null) return;
    const root = codec as { value?: Record<string, unknown> } & Record<string, unknown>;
    const map =
      typeof root.value === "object" && root.value !== null
        ? (root.value as Record<string, unknown>)
        : root;
    const damageTypeEntry = map["minecraft:damage_type"] as Record<string, unknown> | undefined;
    if (typeof damageTypeEntry !== "object" || damageTypeEntry === null) return;
    // Unwrap raw prismarine-nbt (4 `.value` hops) or simplified NBT list shapes.
    let cursor: unknown = damageTypeEntry;
    let entries: readonly unknown[] | null = null;
    for (let depth = 0; depth < 6; depth += 1) {
      if (Array.isArray(cursor)) {
        entries = cursor;
        break;
      }
      if (typeof cursor !== "object" || cursor === null || !("value" in cursor)) {
        break;
      }
      cursor = (cursor as { value?: unknown }).value;
    }
    if (entries === null) return;
    const next = new Map<number, string>();
    for (const item of entries) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as { id?: unknown; name?: unknown };
      const rawId =
        typeof rec.id === "object" && rec.id !== null && "value" in rec.id
          ? (rec.id as { value?: unknown }).value
          : rec.id;
      const rawName =
        typeof rec.name === "object" && rec.name !== null && "value" in rec.name
          ? (rec.name as { value?: unknown }).value
          : rec.name;
      if (
        typeof rawId === "number" &&
        Number.isInteger(rawId) &&
        typeof rawName === "string" &&
        rawName.length > 0
      ) {
        next.set(rawId, rawName.replace(/^minecraft:/, ""));
      }
    }
    if (next.size > 0) {
      this.damageTypeById = next;
    }
  }

  private handleDamageBotLifecycle(event: MinecraftBotLifecycleEvent): void {
    if (event.kind === "detached") {
      this.detachDamageListeners?.();
      this.detachDamageListeners = null;
      this.lastDamageContext = null;
      this.lastHurtAnimation = null;
      this.damageTypeById.clear();
      return;
    }
    const botRecord = event.bot as unknown as {
      readonly entity?: { readonly id?: unknown; readonly position?: unknown; readonly yaw?: unknown };
      readonly entities?: Record<
        string,
        {
          readonly id?: unknown;
          readonly name?: unknown;
          readonly type?: unknown;
          readonly position?: unknown;
          readonly velocity?: unknown;
        }
      >;
      readonly registry?: { readonly loginPacket?: { readonly dimensionCodec?: unknown } };
      readonly _client?: {
        on?: (ev: string, fn: (packet: unknown) => void) => void;
        prependListener?: (ev: string, fn: (packet: unknown) => void) => void;
        removeListener?: (ev: string, fn: (packet: unknown) => void) => void;
      };
    };
    if (this.damageTypeById.size === 0) {
      this.populateDamageTypes(botRecord.registry?.loginPacket?.dimensionCodec);
    }
    if (event.kind !== "attached") return;
    this.detachDamageListeners?.();
    this.detachDamageListeners = null;
    const client = botRecord._client;
    if (client === undefined) return;
    const onLogin = (packet: unknown): void => {
      if (typeof packet === "object" && packet !== null && "dimensionCodec" in packet) {
        this.populateDamageTypes((packet as { dimensionCodec?: unknown }).dimensionCodec);
      }
    };
    const onHurtAnimation = (packet: unknown): void => {
      if (typeof packet !== "object" || packet === null) return;
      const rec = packet as { entityId?: unknown; yaw?: unknown };
      const selfId = botRecord.entity?.id;
      if (typeof selfId !== "number" || rec.entityId !== selfId) return;
      const botYaw = botRecord.entity?.yaw;
      if (typeof rec.yaw !== "number" || typeof botYaw !== "number") return;
      const direction = compassFromHurtAnimationYaw(rec.yaw, botYaw);
      if (direction === null) return;
      const now = this.clock();
      this.lastHurtAnimation = { at: now, direction };
      if (
        this.lastDamageContext !== null &&
        now - this.lastDamageContext.at >= 0 &&
        now - this.lastDamageContext.at <= HURT_ANIMATION_WINDOW_MS &&
        this.lastDamageContext.incomingDirection === null &&
        !isNonDirectionalDamageType(this.lastDamageContext.damageType)
      ) {
        this.lastDamageContext = {
          ...this.lastDamageContext,
          incomingDirection: direction,
          directionSource: "hurt_animation_yaw",
        };
      }
    };
    const onDamageEvent = (packet: unknown): void => {
      if (typeof packet !== "object" || packet === null) return;
      const rec = packet as {
        entityId?: unknown;
        sourceTypeId?: unknown;
        sourceCauseId?: unknown;
        sourceDirectId?: unknown;
        sourcePosition?: unknown;
      };
      const selfId = botRecord.entity?.id;
      if (typeof selfId !== "number" || rec.entityId !== selfId) return;
      if (this.damageTypeById.size === 0) {
        this.populateDamageTypes(botRecord.registry?.loginPacket?.dimensionCodec);
      }
      const damageType =
        typeof rec.sourceTypeId === "number" && Number.isInteger(rec.sourceTypeId)
          ? (this.damageTypeById.get(rec.sourceTypeId) ??
              DEFAULT_MC_1_20_1_DAMAGE_TYPES[rec.sourceTypeId] ??
              null)
          : null;
      const causeEntityIdNum =
        typeof rec.sourceCauseId === "number" &&
        Number.isInteger(rec.sourceCauseId) &&
        rec.sourceCauseId > 0
          ? rec.sourceCauseId - 1
          : null;
      const directEntityIdNum =
        typeof rec.sourceDirectId === "number" &&
        Number.isInteger(rec.sourceDirectId) &&
        rec.sourceDirectId > 0
          ? rec.sourceDirectId - 1
          : null;
      const causeEntity =
        causeEntityIdNum !== null ? botRecord.entities?.[String(causeEntityIdNum)] : undefined;
      const directEntity =
        directEntityIdNum !== null ? botRecord.entities?.[String(directEntityIdNum)] : undefined;
      const sourceName =
        typeof causeEntity?.name === "string" && causeEntity.name.length > 0
          ? causeEntity.name
          : typeof causeEntity?.type === "string" && causeEntity.type.length > 0
            ? causeEntity.type
            : null;
      const directSourceName =
        typeof directEntity?.name === "string" && directEntity.name.length > 0
          ? directEntity.name
          : typeof directEntity?.type === "string" && directEntity.type.length > 0
            ? directEntity.type
            : null;
      const packetSourcePos = readFiniteVec3(rec.sourcePosition);
      const selfPos = readFiniteVec3(botRecord.entity?.position);
      const now = this.clock();
      const recentHurtDir =
        this.lastHurtAnimation !== null &&
        now - this.lastHurtAnimation.at >= 0 &&
        now - this.lastHurtAnimation.at <= HURT_ANIMATION_WINDOW_MS
          ? this.lastHurtAnimation.direction
          : null;
      const resolved = resolveIncomingDamageDirection({
        damageType,
        selfPosition: selfPos,
        causePosition: readFiniteVec3(causeEntity?.position),
        directPosition: readFiniteVec3(directEntity?.position),
        directVelocity: readFiniteVec3(directEntity?.velocity),
        packetSourcePosition: packetSourcePos,
        hurtAnimationDirection: recentHurtDir,
      });
      this.lastDamageContext = {
        at: now,
        damageType,
        sourceEntityId: causeEntityIdNum === null ? null : String(causeEntityIdNum),
        sourceName,
        directSourceName,
        sourcePosition: resolved.sourcePosition ?? packetSourcePos,
        incomingDirection: resolved.incomingDirection,
        incomingVerticalDelta: resolved.incomingVerticalDelta,
        sourceDistance: resolved.sourceDistance,
        directionSource: resolved.directionSource,
      };
    };
    client.on?.("login", onLogin);
    if (typeof client.prependListener === "function") {
      client.prependListener("damage_event", onDamageEvent);
      client.prependListener("hurt_animation", onHurtAnimation);
    } else {
      client.on?.("damage_event", onDamageEvent);
      client.on?.("hurt_animation", onHurtAnimation);
    }
    this.detachDamageListeners = () => {
      client.removeListener?.("login", onLogin);
      client.removeListener?.("damage_event", onDamageEvent);
      client.removeListener?.("hurt_animation", onHurtAnimation);
    };
  }

  private enrichDamageEvent(raw: unknown, type: string | null): unknown {
    if (type === "player.respawned") {
      this.lastDamageContext = null;
      this.lastHurtAnimation = null;
      return raw;
    }
    if (typeof raw !== "object" || raw === null || !("facts" in raw)) {
      return raw;
    }
    const envelope = raw as { readonly facts?: Record<string, unknown> };
    const facts = envelope.facts;
    if (facts === undefined) return raw;
    const now = this.clock();
    const ctx = this.lastDamageContext;
    const ageMs = ctx === null ? Infinity : now - ctx.at;
    if (type === "player.hurt") {
      if (ctx !== null && ageMs >= 0 && ageMs <= 1_500) {
        return {
          ...envelope,
          facts: {
            ...facts,
            sourceEntityId: facts.sourceEntityId ?? ctx.sourceEntityId,
            sourceName: facts.sourceName ?? ctx.sourceName,
            ...(ctx.damageType === null ? {} : { damageType: ctx.damageType }),
            ...(ctx.directSourceName === null ? {} : { directSourceName: ctx.directSourceName }),
            ...(ctx.sourcePosition === null ? {} : { sourcePosition: ctx.sourcePosition }),
            ...(ctx.incomingDirection === null ? {} : { incomingDirection: ctx.incomingDirection }),
            ...(ctx.incomingVerticalDelta === null
              ? {}
              : { incomingVerticalDelta: ctx.incomingVerticalDelta }),
            ...(ctx.sourceDistance === null ? {} : { sourceDistance: ctx.sourceDistance }),
            ...(ctx.directionSource === null ? {} : { directionSource: ctx.directionSource }),
          },
        };
      }
      const hurtAnim = this.lastHurtAnimation;
      if (
        hurtAnim !== null &&
        now - hurtAnim.at >= 0 &&
        now - hurtAnim.at <= HURT_ANIMATION_WINDOW_MS
      ) {
        return {
          ...envelope,
          facts: {
            ...facts,
            incomingDirection: hurtAnim.direction,
            directionSource: "hurt_animation_yaw",
          },
        };
      }
      return raw;
    }
    if (ctx === null) return raw;
    if (type === "player.health_changed" && ageMs >= 0 && ageMs <= 1_500) {
      const health = facts.health;
      const previousHealth = facts.previousHealth;
      if (
        typeof health === "number" &&
        typeof previousHealth === "number" &&
        health < previousHealth
      ) {
        return {
          ...envelope,
          facts: {
            ...facts,
            ...(ctx.damageType === null ? {} : { damageType: ctx.damageType }),
            ...(ctx.sourceName === null ? {} : { damageSourceName: ctx.sourceName }),
            ...(ctx.sourceEntityId === null ? {} : { damageSourceEntityId: ctx.sourceEntityId }),
            ...(ctx.directSourceName === null ? {} : { directSourceName: ctx.directSourceName }),
            ...(ctx.incomingDirection === null ? {} : { incomingDirection: ctx.incomingDirection }),
            ...(ctx.incomingVerticalDelta === null
              ? {}
              : { incomingVerticalDelta: ctx.incomingVerticalDelta }),
            ...(ctx.sourceDistance === null ? {} : { sourceDistance: ctx.sourceDistance }),
            ...(ctx.directionSource === null ? {} : { directionSource: ctx.directionSource }),
          },
        };
      }
    }
    if (
      type === "player.death" &&
      ageMs >= 0 &&
      ((ageMs <= 2_000 && ctx.damageType !== null) ||
        (facts.lastHurtSource === undefined && ageMs <= 15_000))
    ) {
      const label =
        ctx.sourceName !== null && ctx.damageType !== null
          ? `${ctx.sourceName} [${ctx.damageType}]`
          : ctx.sourceName !== null
            ? ctx.sourceName
            : ctx.damageType !== null
              ? `${ctx.damageType} (environmental)`
              : null;
      if (label !== null) {
        return {
          ...envelope,
          facts: {
            ...facts,
            lastHurtSource: label,
          },
        };
      }
    }
    return raw;
  }

  private async attachOwnerEvents(): Promise<void> {
    this.unsubscribeOwner?.();
    const owner = this.owner;
    this.unsubscribeOwner = await owner.eventSource.subscribe((raw) => {
      const type = rawEventType(raw);
      if (type === "connection.ended" || type === "connection.kicked") {
        this.connected = false;
        this.markHealth("disconnected");
        this.pauseVisibility();
      }
      if (type === "connection.dimension_changed") {
        const spatial = this.spatial;
        if (
          owner === this.owner &&
          spatial !== undefined &&
          this.spatialReady &&
          !this.closed
        ) {
          const identity = owner.readEnvironmentIdentity();
          try {
            spatial.bindSourceEpoch(identity.sourceEpoch);
            if (
              this.visibilityOptions !== undefined &&
              identity.dimension.length > 0 &&
              identity.dimension !== "unknown" &&
              identity.environmentRevision.length > 0
            ) {
              bindSpatialSourceContext(
                spatial,
                identity.sourceEpoch,
                identity.environmentRevision,
                identity.dimension
              );
            }
            this.lastLoggedSpatialIngestError.delete("dimension_changed");
          } catch (error) {
            this.recordSpatialIngestError("dimension_changed", error);
          }
        }
        this.scheduleVisibilityRestart();
        const facts =
          typeof raw === "object" && raw !== null && "facts" in raw
            ? (raw as { facts?: { to?: unknown } }).facts
            : undefined;
        if (typeof facts?.to === "string") {
          this.progression.observeDimension(facts.to, this.clock());
        }
      }
      if (type === "chat.message") {
        const facts =
          typeof raw === "object" && raw !== null && "facts" in raw
            ? (raw as { facts?: { username?: unknown; text?: unknown } }).facts
            : undefined;
        if (facts?.username === null && typeof facts.text === "string") {
          this.progression.observeSystemMessage(
            facts.text,
            this.connection.username,
            this.clock()
          );
        }
      }
      if (
        type === "world.explosion" &&
        !this.closed &&
        this.connected &&
        isMinecraftRawEvent(raw, owner.eventSource.id) &&
        raw.facts.type === "world.explosion"
      ) {
        const { affectedBlocks, affectedBlockCount, destroyedBlocks, position, radius } = raw.facts;
        const craterDim = owner.readEnvironmentIdentity().dimension;
        this.ensureExplosionCratersLoaded();
        const nextCraters = recordExplosionCrater(this.trackedExplosionCraters, {
          dimension: craterDim,
          position,
          ...(radius == null ? {} : { radius }),
          affectedBlockCount,
          ...(affectedBlocks === undefined ? {} : { affectedBlocks }),
          ...(destroyedBlocks === undefined ? {} : { destroyedBlocks }),
          recordedAt: this.clock(),
        });
        if (nextCraters !== this.trackedExplosionCraters) {
          this.trackedExplosionCraters = nextCraters;
          const craterPath = this.explosionCratersPath();
          if (craterPath !== null) saveExplosionCraters(craterPath, this.trackedExplosionCraters);
        }
        let bounds: SpatialBlueprintBounds;
        if (affectedBlocks !== undefined && affectedBlocks.length > 0) {
          const xs = affectedBlocks.map((block) => block.x);
          const ys = affectedBlocks.map((block) => block.y);
          const zs = affectedBlocks.map((block) => block.z);
          bounds = {
            min: { x: Math.min(...xs) - 1, y: Math.min(...ys) - 1, z: Math.min(...zs) - 1 },
            max: { x: Math.max(...xs) + 1, y: Math.max(...ys) + 1, z: Math.max(...zs) + 1 },
          };
        } else {
          const { x, y, z } = position;
          const r = Math.min(6, Math.max(2, Math.ceil(radius ?? 4)));
          bounds = {
            min: { x: Math.floor(x - r), y: Math.floor(y - r), z: Math.floor(z - r) },
            max: { x: Math.ceil(x + r), y: Math.ceil(y + r), z: Math.ceil(z + r) },
          };
        }
        // Read the updated chunks on the next tick. Packet coordinates only
        // select the region; its spatial evidence comes from live sight lines.
        setTimeout(() => {
          if (
            this.closed ||
            !this.connected ||
            this.owner !== owner ||
            owner.eventSource.capabilities.sourceEpoch !== raw.sourceEpoch
          ) return;
          void this.observeSpatialRegion(bounds).catch(() => undefined);
          this.scheduleSnapshot("full");
        }, 0).unref?.();
      }
      const forwarded = this.enrichDamageEvent(raw, type);
      const isUrgentHealthDrop = (() => {
        if (type !== "player.health_changed" || typeof raw !== "object" || raw === null || !("facts" in raw)) {
          return false;
        }
        const facts = (raw as {
          facts?: {
            health?: unknown;
            previousHealth?: unknown;
            oxygen?: unknown;
            previousOxygen?: unknown;
          };
        }).facts;
        if (facts === undefined) return false;
        const healthDropped =
          typeof facts.health === "number" &&
          typeof facts.previousHealth === "number" &&
          facts.health < facts.previousHealth;
        const lowOxygenDropped =
          typeof facts.oxygen === "number" &&
          facts.oxygen <= 10 &&
          (facts.previousOxygen == null ||
            (typeof facts.previousOxygen === "number" && facts.oxygen < facts.previousOxygen));
        return healthDropped || lowOxygenDropped;
      })();
      const urgentHurt = type === "player.hurt" || isUrgentHealthDrop;
      if (urgentHurt && !this.closed && this.connected && this.owner === owner) {
        const now = Date.now();
        this.hurtPhysicsUntil = now + HURT_PHYSICS_GRACE_MS;
        if (now - this.lastImmediateHurtSnapshotAt >= HURT_IMMEDIATE_SNAPSHOT_MIN_INTERVAL_MS) {
          this.lastImmediateHurtSnapshotAt = now;
          try {
            const snapshot = owner.captureSnapshot({ includeNotableBlocks: false });
            this.publishSnapshot(snapshot, { skipSpatialIngest: true, fullBlockScan: false });
          } catch {
            // A failed refresh must still let the hurt event reach subscribers.
          }
        }
      }
      for (const listener of this.listeners) {
        listener(forwarded);
      }
      if (urgentHurt) {
        this.scheduleSnapshot("light", HURT_SNAPSHOT_DELAY_MS, false);
      } else if (
        type === "player.death" ||
        type === "entity.approached" ||
        type === "entity.fuse" ||
        type === "connection.spawned" ||
        type === "connection.ended" ||
        type === "connection.kicked"
      ) {
        this.scheduleSnapshot("light", 20);
      } else if (
        type === "connection.dimension_changed" ||
        type === "player.respawned"
      ) {
        this.scheduleSnapshot("full", 0);
      } else if (type !== "world.explosion") {
        // Coalesce frequent health-regen, entity spawn/despawn, and chat bursts.
        this.scheduleSnapshot("light", 200, true);
      }
    });
  }

  private clearScheduledSnapshot(): void {
    if (this.snapshotTimer !== null) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    this.snapshotDueAt = null;
    this.snapshotWaitsForHurt = false;
    this.pendingSnapshotMode = null;
    this.hurtPhysicsUntil = 0;
    this.lastImmediateHurtSnapshotAt = -Infinity;
    this.lastContainerRefreshAt = -Infinity;
  }

  /**
   * Refreshes the observation stream on a timer to give Mineflayer's 50ms
   * physics loop room to run. Light snapshots skip the notable-block DDA
   * scan and spatial snapshot ingest. Full snapshots are spaced at least 500ms apart.
   */
  private scheduleSnapshot(
    mode: SnapshotMode = "light",
    delayMs = 0,
    deferForHurt = false
  ): void {
    if (this.closed) return;
    if (mode === "full" || this.pendingSnapshotMode === null) {
      this.pendingSnapshotMode = mode;
    }
    const now = Date.now();
    const hurtRefreshAt = this.hurtPhysicsUntil - HURT_PHYSICS_GRACE_MS + HURT_SNAPSHOT_DELAY_MS;
    const targetDueAt = deferForHurt ? Math.max(now + delayMs, hurtRefreshAt) : now + delayMs;
    if (this.snapshotTimer !== null && this.snapshotDueAt !== null) {
      // A new hit can postpone a waiting routine refresh. Urgent events keep
      // their earlier deadline when they share the same pending snapshot.
      const postpone = deferForHurt && this.snapshotWaitsForHurt && this.snapshotDueAt < hurtRefreshAt;
      if (targetDueAt >= this.snapshotDueAt && !postpone) {
        if (!deferForHurt) this.snapshotWaitsForHurt = false;
        return;
      }
      clearTimeout(this.snapshotTimer);
    }
    this.snapshotDueAt = targetDueAt;
    this.snapshotWaitsForHurt = deferForHurt;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      this.snapshotDueAt = null;
      this.snapshotWaitsForHurt = false;
      const requestedMode = this.pendingSnapshotMode ?? "light";
      this.pendingSnapshotMode = null;
      if (this.closed) return;
      try {
        const now = Date.now();
        const elapsedSinceFull = now - this.lastFullSnapshotAt;
        const runFull = requestedMode === "full" && elapsedSinceFull >= 500;
        if (runFull) {
          this.lastFullSnapshotAt = now;
        }
        const snapshot = this.owner.captureSnapshot(
          runFull
            ? { includeNotableBlockObservations: true }
            : { includeNotableBlocks: false }
        );
        this.publishSnapshot(snapshot, {
          skipSpatialIngest: !runFull,
          fullBlockScan: runFull,
        });
        if (runFull) {
          void this.ingestImmediateCorridor(snapshot);
        }
        if (requestedMode === "full" && !runFull) {
          // Defer rather than drop a throttled full snapshot so structural
          // events and action completions always get their full scan & ingest.
          this.scheduleSnapshot("full", Math.max(1, 500 - elapsedSinceFull));
        }
      } catch {
        // Keep the event path and lifecycle intact; the next snapshot may
        // succeed once the connection state is readable again.
      }
    }, targetDueAt - now);
  }

  private markHealth(state: AdapterHealth["state"], detail?: string): void {
    this.health = {
      state,
      since: this.clock(),
      ...(detail === undefined ? {} : { detail }),
    };
  }

  async initialize(): Promise<void> {
    if (this.connected) return;
    if (this.initializeAttempt !== null) return this.initializeAttempt;
    this.initializeAttempt = (async () => {
      const owner = this.owner;
      try {
        // Construction never writes host data. The host owns this private
        // directory; composition passes the path but does not create it, and
        // the ledger/spatial backend need it before their first write.
        mkdirSync(this.input.dataDir, { recursive: true });
        if (
          this.connection.observerEnabled === true &&
          this.options.observerBridgeFactory !== undefined &&
          this.observerBridge === null
        ) {
          try {
            this.observerBridge = await this.options.observerBridgeFactory({
              observer: this.readObserverConfig(),
              connection: {
                host: this.connection.host,
                port: this.connection.port,
                username: this.connection.username,
                version: this.connection.version,
              },
              worldIdentity: this.input.worldIdentity,
              dataDir: this.input.dataDir,
            });
          } catch {
            // Observer bridge creation failure must never prevent gameplay connection.
            this.observerBridge = null;
          }
        }
        await owner.initialize();
        if (this.spatial !== undefined) {
          if (!this.spatialReady) {
            await this.spatial.initialize();
            this.spatialReady = true;
          }
          const identity = owner.readEnvironmentIdentity();
          this.spatial.bindSourceEpoch(identity.sourceEpoch);
          if (
            this.visibilityOptions !== undefined &&
            identity.dimension !== "unknown"
          ) {
            bindSpatialSourceContext(
              this.spatial,
              identity.sourceEpoch,
              identity.environmentRevision,
              identity.dimension
            );
          }
        }
        await this.attachOwnerEvents();
        this.connected = true;
        this.markHealth("ready");
        const snapshot = owner.captureSnapshot({
          includeNotableBlockObservations: true,
        });
        this.lastSpatialCorridorCell = null;
        if (this.spatial !== undefined && this.spatialReady) {
          await this.spatial.ingestSnapshot(snapshot);
          await this.ingestImmediateCorridor(snapshot);
          this.startSpatialCheckpointTimer();
        }
        this.lastFullSnapshotAt = Date.now();
        this.publishSnapshot(snapshot, {
          skipSpatialIngest: true,
          fullBlockScan: true,
        });
        if (!this.closed) {
          this.visibilityScheduler?.start();
          this.horizonScheduler?.start();
          this.entityScheduler?.start();
          this.startIdleStatusRefreshTimer();
        }
      } catch (error) {
        this.connected = false;
        this.markHealth(
          "failed",
          error instanceof Error ? error.message : String(error)
        );
        throw error;
      }
    })();
    try {
      await this.initializeAttempt;
    } finally {
      this.initializeAttempt = null;
    }
  }

  async reconnect(): Promise<void> {
    this.clearScheduledSnapshot();
    this.stopIdleStatusRefreshTimer();
    this.stopSpatialCheckpointTimer();
    this.lastSpatialCorridorCell = null;
    this.publishedObservationSignatures.clear();
    this.syncedSpatialContainerFacts.clear();
    this.syncedWorldContainerFacts.clear();
    this.unsubscribeOwner?.();
    this.unsubscribeOwner = null;
    this.connected = false;
    this.markHealth("connecting");
    await this.stopVisibility();
    const previous = this.owner;
    if (previous !== null) {
      await previous.shutdown();
    }
    // Close the spatial instance bound to the old owner token/epoch before the
    // replacement owner opens the same database (the rebuilt owner resets
    // sourceEpoch and generates a fresh ownerId regardless of visibilityOptions).
    await this.closeSpatial();
    this.buildOwner();
    this.attachPerceptionSignals();
    this.spatial = this.createSpatial(this.owner);
    await this.initialize();
  }

  /** Releases one lease; the host closes only when the last one is gone. */
  private async releaseLease(): Promise<void> {
    if (this.leaseCount > 0) {
      this.leaseCount -= 1;
    }
    if (this.leaseCount === 0) {
      await this.shutdown();
    }
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearScheduledSnapshot();
    this.stopIdleStatusRefreshTimer();
    this.publishedObservationSignatures.clear();
    this.syncedSpatialContainerFacts.clear();
    this.syncedWorldContainerFacts.clear();
    this.leaseCount = 0;
    this.connected = false;
    for (const key of this.spatialKeys) {
      this.spatialAnchors.delete(key);
    }
    this.spatialKeys = [];
    this.unsubscribeOwner?.();
    this.unsubscribeOwner = null;
    for (const unsubscribe of this.perceptionUnsubscribers) {
      try {
        unsubscribe();
      } catch {
        // Detaching a signal must not prevent shutdown.
      }
    }
    this.perceptionUnsubscribers.length = 0;
    await this.stopVisibility();
    const worker = this.perceptionWorker;
    this.perceptionWorker = null;
    if (worker !== null) {
      await worker.dispose();
    }
    try {
      await this.owner.shutdown();
    } finally {
      const bridge = this.observerBridge;
      this.observerBridge = null;
      if (bridge !== null) {
        try {
          await bridge.close();
        } catch {
          // Observer cleanup failure must not block adapter shutdown.
        }
      }
      try {
        await this.closeSpatial();
      } finally {
        this.markHealth("disconnected");
      }
    }
  }

  private resolvePerceptionWorker(
    seam: NonNullable<ReturnType<typeof readMinecraftVisibilitySeam>>
  ): PerceptionWorkerHost | null {
    const source = seam.readWorldSource?.() ?? null;
    if (source === null) return null;
    if (this.perceptionWorker === null) {
      this.perceptionWorker = new PerceptionWorkerHost();
    }
    return this.perceptionWorker.attachSource(source)
      ? this.perceptionWorker
      : null;
  }

  private async runVisibilityScan(
    trigger: MinecraftVisibilityScanTrigger,
    signal: AbortSignal
  ): Promise<void> {
    const options = this.visibilityOptions;
    if (options === undefined) return;
    if (Date.now() < this.hurtPhysicsUntil) {
      this.skipVisibility("hurt physics grace window");
      return;
    }
    const owner = this.owner;
    const seam = readMinecraftVisibilitySeam(owner);
    if (seam === undefined) {
      this.skipVisibility("the owner has no visibility seam");
      return;
    }
    const pose = seam.readPose();
    if (pose === null || pose.bounds === null) {
      this.skipVisibility("the current pose or dimension bounds are unavailable");
      return;
    }
    const spatial = this.spatial;
    if (spatial === undefined || !this.spatialReady) {
      this.skipVisibility("the spatial owner is not ready");
      return;
    }
    this.lastVisibilityContext = Object.freeze({
      ownerId: pose.scope.ownerId,
      dimension: pose.scope.dimension,
      sourceEpoch: pose.scope.sourceEpoch,
      environmentRevision: pose.scope.environmentRevision,
    });
    this.lastVisibilitySkip = null;
    // Adaptive resolution: while moving/turning ("pose"), use a lighter 32x16
    // ray grid across the same 105x68 FOV; initial spawn and settled idle
    // passes run at full configured detail (48x24).
    const effectiveLimits: MinecraftVisibilityLimits =
      trigger === "pose" &&
      options.limits.gridColumns >= 48 &&
      options.limits.gridRows >= 24
        ? {
            ...options.limits,
            gridColumns: 32,
            gridRows: 16,
            maxPlannedRays: Math.min(options.limits.maxPlannedRays, 512),
          }
        : options.limits;
    const worker = this.resolvePerceptionWorker(seam);
    let result: MinecraftVisibilityScanResult | null = null;
    if (worker !== null) {
      try {
        result = await worker.scanVisibility({
          pose: { eye: pose.eye, yaw: pose.yaw, pitch: pose.pitch },
          bounds: pose.bounds,
          scope: pose.scope,
          config: effectiveLimits,
          observedAt: this.clock(),
          signal,
        });
      } catch {
        if (!this.perceptionScopeCurrent(owner, pose.scope, signal)) return;
        result = null;
      }
    }
    if (result === null) {
      result = await scanMinecraftVisibility({
        pose: { eye: pose.eye, yaw: pose.yaw, pitch: pose.pitch },
        bounds: pose.bounds,
        scope: pose.scope,
        config: effectiveLimits,
        readBlock: (position) => seam.readBlock(position),
        now: this.clock,
        yieldControl: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
        isScopeCurrent: () =>
          this.perceptionScopeCurrent(owner, pose.scope, signal),
        signal,
      });
    }
    this.lastVisibilityScan = Object.freeze({
      trigger,
      status: result.status,
      partialReason: result.partialReason,
      discardReason: result.discardReason,
      plannedRays: result.plannedRays,
      completedRays: result.completedRays,
      surfaces: result.surfaces.length,
      air: result.air.length,
      gaps: result.gaps.length,
      diagnostics: result.diagnostics.length,
      elapsedMs: result.elapsedMs,
    });
    if (result.status === "discarded") return;
    if (result.surfaces.length === 0 && result.air.length === 0) return;
    if (!this.perceptionScopeCurrent(owner, pose.scope, signal)) return;
    // A dimension can become known after the sampler started; bind the
    // current scope here so the first batch is not rejected as unbound.
    bindSpatialSourceContext(
      spatial,
      pose.scope.sourceEpoch,
      pose.scope.environmentRevision,
      pose.scope.dimension
    );
    this.lastVisibilityIngest = await ingestVisionBatch(spatial, {
      online: true,
      worldIdentity: pose.scope.worldIdentity,
      worldGeneration: pose.scope.worldGeneration,
      ownerId: pose.scope.ownerId,
      dimension: pose.scope.dimension,
      sourceEpoch: pose.scope.sourceEpoch,
      environmentRevision: pose.scope.environmentRevision,
      surfaces: result.surfaces.map((surface) => ({
        position: surface.position,
        name: surface.name,
        properties: surface.properties,
        observedAt: surface.observedAt,
      })),
      air: result.air.map((cell) => ({
        position: cell.position,
        observedAt: cell.observedAt,
      })),
      gaps: result.gaps.length,
      maxWrites: options.writeBatchSize,
      maxAirUpdates: options.maxAirUpdates,
    });
    if (this.lastVisibilityIngest.ok) this.lastVisibilityError = null;
  }

  private async runHorizonScan(
    _trigger: MinecraftVisibilityScanTrigger,
    signal: AbortSignal
  ): Promise<void> {
    if (Date.now() < this.hurtPhysicsUntil) return;
    const owner = this.owner;
    const seam = readMinecraftVisibilitySeam(owner);
    if (seam === undefined) return;
    const pose = seam.readPose();
    if (pose === null || pose.bounds === null) return;
    const worker = this.resolvePerceptionWorker(seam);
    let result: MinecraftHorizonScanResult | null = null;
    if (worker !== null) {
      try {
        result = await worker.scanHorizon({
          pose: { eye: pose.eye, yaw: pose.yaw, pitch: pose.pitch },
          bounds: pose.bounds,
          scope: pose.scope,
          config: this.horizonConfig,
          observedAt: this.clock(),
          signal,
        });
      } catch {
        if (!this.perceptionScopeCurrent(owner, pose.scope, signal)) return;
        result = null;
      }
    }
    if (result === null) {
      result = await scanMinecraftHorizon({
        pose: { eye: pose.eye, yaw: pose.yaw, pitch: pose.pitch },
        bounds: pose.bounds,
        scope: pose.scope,
        config: this.horizonConfig,
        readBlock: (position) => seam.readBlock(position),
        now: () => performance.now(),
        yieldControl: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
        isScopeCurrent: () =>
          this.perceptionScopeCurrent(owner, pose.scope, signal),
        signal,
      });
    }
    if (result.status === "discarded") return;
    if (!this.perceptionScopeCurrent(owner, pose.scope, signal)) return;
    this.latestHorizon = {
      result,
      scope: pose.scope,
      capturedAt: this.clock(),
    };
    const spatial = this.spatial;
    if (
      spatial !== undefined &&
      this.spatialReady &&
      result.anchorSurfaces.length > 0
    ) {
      bindSpatialSourceContext(
        spatial,
        pose.scope.sourceEpoch,
        pose.scope.environmentRevision,
        pose.scope.dimension
      );
      await ingestVisionBatch(spatial, {
        online: true,
        worldIdentity: pose.scope.worldIdentity,
        worldGeneration: pose.scope.worldGeneration,
        ownerId: pose.scope.ownerId,
        dimension: pose.scope.dimension,
        sourceEpoch: pose.scope.sourceEpoch,
        environmentRevision: pose.scope.environmentRevision,
        surfaces: result.anchorSurfaces.map((surface) => ({
          position: surface.position,
          name: surface.name,
          properties: surface.properties,
          observedAt: surface.observedAt,
        })),
        air: [],
        gaps: 0,
        maxWrites: this.horizonConfig.maxAnchorSurfaces,
        maxAirUpdates: 0,
      });
    }
  }

  private skipVisibility(reason: string): void {
    this.visibilitySkipped += 1;
    this.lastVisibilitySkip = reason;
  }

  private perceptionScopeCurrent(
    owner: MinecraftAdapter,
    scope: MinecraftVisibilityScanResult["scope"] | MinecraftVisibilityScope,
    signal: AbortSignal
  ): boolean {
    if (signal.aborted) return false;
    if (this.owner !== owner) return false;
    const current = readMinecraftVisibilitySeam(owner)?.readPose();
    if (current === null || current === undefined) return false;
    const next = current.scope;
    return (
      next.ownerId === scope.ownerId &&
      next.worldIdentity === scope.worldIdentity &&
      next.worldGeneration === scope.worldGeneration &&
      next.dimension === scope.dimension &&
      next.sourceEpoch === scope.sourceEpoch &&
      next.environmentRevision === scope.environmentRevision
    );
  }

  private activePerceptionSchedulers(): MinecraftVisibilityScheduler[] {
    return [
      this.visibilityScheduler,
      this.horizonScheduler,
      this.entityScheduler,
    ].filter(
      (scheduler): scheduler is MinecraftVisibilityScheduler =>
        scheduler !== null
    );
  }

  private pauseVisibility(): void {
    this.clearPerceptionState();
    const schedulers = this.activePerceptionSchedulers();
    if (schedulers.length === 0) return;
    this.visibilityTask = this.visibilityTask
      .then(async () => {
        for (const scheduler of schedulers) await scheduler.stop();
      })
      .catch((error) => {
        this.lastVisibilityError = describeVisibilityError(error);
      });
  }

  private clearPerceptionState(): void {
    this.latestEntities = null;
    this.latestHorizon = null;
    this.soundBuffer?.clear();
    this.soundScopeKey = null;
    this.perceptionWorker?.resetWorldMirror();
  }

  private scheduleVisibilityRestart(): void {
    this.clearPerceptionState();
    const schedulers = this.activePerceptionSchedulers();
    if (schedulers.length === 0) return;
    this.visibilityTask = this.visibilityTask
      .then(async () => {
        for (const scheduler of schedulers) await scheduler.stop();
        if (!this.connected) return;
        const spatial = this.spatial;
        if (
          this.visibilityOptions !== undefined &&
          spatial !== undefined &&
          this.spatialReady
        ) {
          const identity = this.owner.readEnvironmentIdentity();
          if (
            identity.dimension !== "unknown" &&
            identity.environmentRevision.length > 0
          ) {
            bindSpatialSourceContext(
              spatial,
              identity.sourceEpoch,
              identity.environmentRevision,
              identity.dimension
            );
          }
        }
        for (const scheduler of schedulers) scheduler.start();
      })
      .catch((error) => {
        this.lastVisibilityError = describeVisibilityError(error);
      });
  }

  private async stopVisibility(): Promise<void> {
    const schedulers = this.activePerceptionSchedulers();
    this.clearPerceptionState();
    await this.visibilityTask.catch(() => undefined);
    for (const scheduler of schedulers) await scheduler.stop();
  }

  private startSpatialCheckpointTimer(): void {
    this.stopSpatialCheckpointTimer();
    if (
      this.closed ||
      this.spatialCheckpointIntervalMs <= 0 ||
      this.spatial === undefined ||
      !this.spatialReady
    ) {
      return;
    }
    const timer = setInterval(() => {
      void this.runPeriodicSpatialCheckpoint();
    }, this.spatialCheckpointIntervalMs);
    timer.unref?.();
    this.spatialCheckpointTimer = timer;
  }

  private stopSpatialCheckpointTimer(): void {
    if (this.spatialCheckpointTimer !== null) {
      clearInterval(this.spatialCheckpointTimer);
      this.spatialCheckpointTimer = null;
    }
  }

  private startIdleStatusRefreshTimer(
    delayMs = this.idleStatusRefreshIntervalMs
  ): void {
    this.stopIdleStatusRefreshTimer();
    if (this.closed || this.idleStatusRefreshIntervalMs <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      this.idleStatusRefreshTimer = null;
      if (this.closed || this.idleStatusRefreshIntervalMs <= 0) {
        return;
      }
      if (
        this.health.state !== "ready" ||
        this.observationListeners.size === 0 ||
        this.snapshotTimer !== null
      ) {
        this.startIdleStatusRefreshTimer(this.idleStatusRefreshIntervalMs);
        return;
      }
      const elapsed = Date.now() - this.lastSnapshotPublishedAt;
      if (elapsed < this.idleStatusRefreshIntervalMs) {
        const remaining = Math.min(
          this.idleStatusRefreshIntervalMs,
          Math.max(1, this.idleStatusRefreshIntervalMs - elapsed)
        );
        this.startIdleStatusRefreshTimer(remaining);
        return;
      }
      this.scheduleSnapshot("full", 0, false);
      this.startIdleStatusRefreshTimer(this.idleStatusRefreshIntervalMs);
    }, Math.max(1, delayMs));
    timer.unref?.();
    this.idleStatusRefreshTimer = timer;
  }

  private stopIdleStatusRefreshTimer(): void {
    if (this.idleStatusRefreshTimer !== null) {
      clearTimeout(this.idleStatusRefreshTimer);
      this.idleStatusRefreshTimer = null;
    }
  }

  private recordPersistenceError(
    stage: "periodic" | "close",
    error: unknown
  ): void {
    const detail = describeVisibilityError(error);
    if (this.visibilityOptions !== undefined) {
      this.lastVisibilityPersistenceError = detail;
    }
    const logKey = `${stage}:${detail}`;
    if (stage === "close" || this.lastLoggedPersistenceError !== logKey) {
      this.lastLoggedPersistenceError = logKey;
      console.error(`[minecraft-spatial] ${stage} checkpoint failed: ${detail}`);
    }
  }

  private recordSpatialIngestError(
    stage: "snapshot" | "dimension_changed",
    error: unknown
  ): void {
    const detail = describeVisibilityError(error);
    if (this.lastLoggedSpatialIngestError.get(stage) !== detail) {
      this.lastLoggedSpatialIngestError.set(stage, detail);
      console.error(`[minecraft-spatial] ${stage} ingest failed: ${detail}`);
    }
  }

  private runPeriodicSpatialCheckpoint(): Promise<void> {
    const spatial = this.spatial;
    if (
      this.closed ||
      !this.connected ||
      spatial === undefined ||
      !this.spatialReady ||
      this.spatialCheckpointInFlight !== null
    ) {
      return this.spatialCheckpointInFlight ?? Promise.resolve();
    }
    if (!spatial.readDiagnostics().pendingChanges) {
      return Promise.resolve();
    }
    const task = spatial
      .checkpoint()
      .then((result) => {
        this.lastLoggedPersistenceError = null;
        if (this.visibilityOptions !== undefined) {
          this.lastVisibilityCheckpoint = result;
        }
      })
      .catch((error) => {
        this.recordPersistenceError("periodic", error);
      })
      .finally(() => {
        if (this.spatialCheckpointInFlight === task) {
          this.spatialCheckpointInFlight = null;
        }
      });
    this.spatialCheckpointInFlight = task;
    return task;
  }

  /**
   * Samples the immediate physical contact corridor around the player's 1x2
   * body column (head, ceiling, 4 cardinal feet/head neighbors, plus visible
   * open-step floors) into spatial memory whenever the player enters a new
   * integer cell. Never reads through opaque walls and never publishes these
   * cells into WorldModel projection.
   */
  private async ingestImmediateCorridor(
    snapshot: ReturnType<MinecraftAdapter["captureSnapshot"]>
  ): Promise<void> {
    const spatial = this.spatial;
    if (
      spatial === undefined ||
      !this.spatialReady ||
      this.closed ||
      snapshot.onlineState !== "online"
    ) {
      return;
    }
    let pos: { readonly x: number; readonly y: number; readonly z: number } | null = null;
    for (const obs of snapshot.observations) {
      if (
        obs.subject.kind === "self" &&
        obs.property.name === "self.position" &&
        obs.status === "observed" &&
        isPlainRecord(obs.value) &&
        obs.value.type === "json" &&
        isPlainRecord(obs.value.value)
      ) {
        const { x, y, z } = obs.value.value;
        if (
          typeof x === "number" &&
          Number.isFinite(x) &&
          typeof y === "number" &&
          Number.isFinite(y) &&
          typeof z === "number" &&
          Number.isFinite(z)
        ) {
          pos = { x, y, z };
          break;
        }
      }
    }
    if (pos === null) return;
    const bx = Math.floor(pos.x);
    const by = Math.floor(pos.y + 0.15);
    const bz = Math.floor(pos.z);
    const cellKey = `${bx},${by},${bz}`;
    if (cellKey === this.lastSpatialCorridorCell) return;
    this.lastSpatialCorridorCell = cellKey;

    const cardinalFeet = [
      { x: bx, y: by, z: bz - 1 },
      { x: bx + 1, y: by, z: bz },
      { x: bx, y: by, z: bz + 1 },
      { x: bx - 1, y: by, z: bz },
    ];
    const sampleCells: { readonly x: number; readonly y: number; readonly z: number }[] = [
      { x: bx, y: by + 1, z: bz },
      { x: bx, y: by + 2, z: bz },
      ...cardinalFeet,
      { x: bx, y: by + 1, z: bz - 1 },
      { x: bx + 1, y: by + 1, z: bz },
      { x: bx, y: by + 1, z: bz + 1 },
      { x: bx - 1, y: by + 1, z: bz },
    ];
    try {
      const feetFacts = this.owner.readBlocks(cardinalFeet).facts;
      for (let i = 0; i < cardinalFeet.length; i += 1) {
        const fact = feetFacts[i];
        const cell = cardinalFeet[i]!;
        if (
          fact !== undefined &&
          fact.status === "observed" &&
          fact.block !== null &&
          !isOpaqueOcclusionBlock(fact.block)
        ) {
          sampleCells.push({ x: cell.x, y: by - 1, z: cell.z });
        }
      }
      const corridor = this.owner.captureSnapshot({
        includeNotableBlocks: false,
        sampleCells,
      });
      await spatial.ingestSnapshot(corridor);
    } catch {
      // Best-effort corridor sample; must not interrupt snapshot scheduling.
    }
  }

  private async closeSpatial(): Promise<void> {
    this.stopSpatialCheckpointTimer();
    this.lastSpatialCorridorCell = null;
    if (this.spatialCheckpointInFlight !== null) {
      await this.spatialCheckpointInFlight.catch(() => undefined);
    }
    const spatial = this.spatial;
    if (spatial === undefined) return;
    const visibility = this.visibilityOptions !== undefined;
    if (visibility) {
      this.lastVisibilityPersistenceError = null;
      this.lastVisibilityClose = null;
    }
    if (this.spatialReady && (visibility || spatial.readDiagnostics().pendingChanges)) {
      try {
        const checkpointed = await spatial.checkpoint();
        this.lastLoggedPersistenceError = null;
        if (visibility) {
          this.lastVisibilityCheckpoint = checkpointed;
        }
      } catch (error) {
        this.recordPersistenceError("close", error);
      }
    }
    try {
      const closed = await spatial.close();
      if (visibility) this.lastVisibilityClose = closed;
    } catch (error) {
      if (visibility) {
        this.lastVisibilityPersistenceError = describeVisibilityError(error);
      }
      throw error;
    } finally {
      this.spatial = undefined;
      this.spatialReady = false;
      this.spatialSnapshotIngestSeq += 1;
      this.lastLoggedSpatialIngestError.clear();
      if (visibility) {
        this.lastVisibilityScan = null;
        this.lastVisibilityIngest = null;
        this.lastVisibilityContext = null;
        this.lastVisibilitySkip = null;
      }
    }
  }

  private async runEntityScan(
    _trigger: MinecraftVisibilityScanTrigger,
    signal: AbortSignal
  ): Promise<void> {
    const options = this.entityOptions;
    if (options === undefined) return;
    if (Date.now() < this.hurtPhysicsUntil) {
      this.entitySkipped += 1;
      this.lastEntitySkip = "hurt physics grace window";
      return;
    }
    const owner = this.owner;
    const seam = readMinecraftVisibilitySeam(owner);
    if (seam === undefined) {
      this.entitySkipped += 1;
      this.lastEntitySkip = "the owner has no visibility seam";
      return;
    }
    const pose = seam.readPose();
    if (pose === null || pose.bounds === null) {
      this.entitySkipped += 1;
      this.lastEntitySkip = "the current pose or dimension bounds are unavailable";
      return;
    }
    const bounds = pose.bounds;
    const entities = seam.readEntities();
    const worker = this.resolvePerceptionWorker(seam);
    let result: MinecraftEntityVisibilityResult | null = null;
    if (worker !== null) {
      try {
        result = await worker.scanEntities({
          pose: { eye: pose.eye, yaw: pose.yaw, pitch: pose.pitch },
          bounds,
          scope: pose.scope,
          config: options.scan,
          candidates: entities.candidates,
          candidatesTruncated: entities.truncated,
          observedAt: this.clock(),
          signal,
        });
      } catch {
        if (!this.perceptionScopeCurrent(owner, pose.scope, signal)) return;
        result = null;
      }
    }
    if (result === null) {
      result = await scanMinecraftEntities({
        pose: { eye: pose.eye, yaw: pose.yaw, pitch: pose.pitch },
        scope: pose.scope,
        config: options.scan,
        candidates: entities.candidates,
        candidatesTruncated: entities.truncated,
        castRay: (direction, maxDistance, maxSteps) =>
          castVisibilityRay({
            pose: { eye: pose.eye, yaw: pose.yaw, pitch: pose.pitch },
            bounds,
            direction,
            maxDistance,
            maxSteps,
            readBlock: (position) => seam.readBlock(position),
          }),
        now: () => performance.now(),
        yieldControl: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
        isScopeCurrent: () =>
          this.perceptionScopeCurrent(owner, pose.scope, signal),
        signal,
      });
    }
    this.lastEntityScan = Object.freeze({
      status: result.status,
      partialReason: result.partialReason,
      discardReason: result.discardReason,
      considered: result.considered,
      tested: result.tested,
      rays: result.rays,
      ddaSteps: result.ddaSteps,
      seen: result.seen.length,
      elapsedMs: result.elapsedMs,
    });
    if (result.status === "discarded") return;
    this.latestEntities = {
      result,
      scope: pose.scope,
      capturedAt: this.clock(),
    };
    this.lastEntitySkip = null;
    this.lastEntityError = null;
  }

  private onSoundSignal(signal: MinecraftSoundSignal): void {
    if (this.closed || !this.connected || this.soundBuffer === null) return;
    try {
      const key = this.perceptionScopeKey();
      if (key !== null && key !== this.soundScopeKey) {
        this.soundBuffer.clear();
        this.soundScopeKey = key;
      }
      const eye =
        readMinecraftVisibilitySeam(this.owner)?.readPose()?.eye ?? null;
      this.soundBuffer.push(signal, eye, key);
      this.lastSoundError = null;
    } catch (error) {
      this.lastSoundError = describeVisibilityError(error);
    }
  }

  private perceptionScopeKey(): string | null {
    const identity = this.owner.readEnvironmentIdentity();
    if (identity.dimension === "unknown") return null;
    return [
      identity.worldIdentity,
      this.input.worldIdentity.generation,
      identity.dimension,
      identity.ownerId,
      String(identity.sourceEpoch),
      identity.environmentRevision,
    ].join("\u0000");
  }

  readPerceptionSummary(): MinecraftPerceptionSummary {
    const now = this.clock();
    const diagnostics: string[] = [];
    const enabled = this.entityOptions !== undefined || this.soundOptions !== undefined;
    const currentKey = this.perceptionScopeKey();
    let entityStatus: MinecraftPerceptionSummary["entityStatus"] = "disabled";
    const entities: MinecraftPerceptionSummaryEntity[] = [];
    if (this.entityOptions !== undefined) {
      if (this.latestEntities === null) {
        entityStatus = "unavailable";
        diagnostics.push("entity:no completed scan");
      } else if (!this.scopeMatches(this.latestEntities.scope)) {
        entityStatus = "scope_changed";
        diagnostics.push("entity:scan belongs to another scope");
      } else if (
        now - this.latestEntities.capturedAt > this.entityOptions.validityMs
      ) {
        entityStatus = "stale";
        diagnostics.push("entity:scan outside the validity window");
      } else if (
        !this.scanPoseStillApplies(this.latestEntities.result.pose)
      ) {
        entityStatus = "stale";
        diagnostics.push("entity:pose changed since the scan");
      } else {
        const entityPartial =
          this.latestEntities.result.status === "partial" ||
          this.latestEntities.result.coverage.truncated > 0;
        entityStatus = entityPartial ? "partial" : "fresh";
        if (this.latestEntities.result.partialReason !== null) {
          diagnostics.push(
            `entity:partial ${this.latestEntities.result.partialReason}`
          );
        }
        if (this.latestEntities.result.coverage.truncated > 0) {
          diagnostics.push("entity:candidate list truncated");
        }
        const seam = readMinecraftVisibilitySeam(this.owner);
        const leashState = seam?.readLeashState?.();
        const liveEntities = new Map(
          (seam?.readEntities().candidates ?? []).map((candidate) => [
            candidate.entityId,
            candidate,
          ])
        );
        let invalidated = 0;
        for (const entity of [...this.latestEntities.result.seen]
          .sort((left, right) => left.distance - right.distance)
          .slice(0, 5)) {
          const live = liveEntities.get(entity.entityId);
          if (
            live === undefined ||
            Math.hypot(
              live.position.x - entity.position.x,
              live.position.y - entity.position.y,
              live.position.z - entity.position.z
            ) > 0.5
          ) {
            invalidated += 1;
            continue;
          }
          let leashedTo: string | undefined;
          if (leashState !== undefined) {
            const holderId = leashState.holders.get(entity.entityId);
            if (holderId !== undefined) leashedTo = leashState.holderTarget(holderId);
          }
          entities.push(
            Object.freeze({
              name: entity.name,
              type: entity.type,
              entityId: entity.entityId,
              position: entity.position,
              ...(entity.item === undefined ? {} : { item: entity.item }),
              ...(leashedTo === undefined ? {} : { leashedTo }),
              distance: entity.distance,
              distanceBand: soundDistanceBand(entity.distance),
              bearingRadians: entity.bearingRadians,
              sectorLabel: compassLabelFromBearing(entity.bearingRadians),
              observedAt: entity.observedAt,
              ageMs: Math.max(0, now - entity.observedAt),
            })
          );
        }
        if (invalidated > 0) {
          entityStatus = "partial";
          diagnostics.push("entity:target moved or removed");
        }
      }
    }
    let soundStatus: MinecraftPerceptionSummary["soundStatus"] = "disabled";
    const sounds: MinecraftPerceptionSummarySound[] = [];
    if (this.soundBuffer !== null) {
      if (
        currentKey !== null &&
        this.soundScopeKey !== null &&
        currentKey !== this.soundScopeKey
      ) {
        // Keep this a pure read; the next signal or lifecycle event clears.
        soundStatus = "scope_changed";
      }
      const clues =
        soundStatus === "scope_changed"
          ? []
          : this.soundBuffer
              .read()
              .filter(
                (clue) => currentKey === null || clue.scope === currentKey
              );
      if (soundStatus !== "scope_changed") {
        soundStatus = clues.length > 0 ? "fresh" : "empty";
      }
      for (const clue of clues.slice(0, 3)) {
        sounds.push(toPerceptionSummarySound(clue, now));
      }
    }
    return Object.freeze({
      enabled,
      capturedAt: now,
      entities: Object.freeze(entities),
      sounds: Object.freeze(sounds),
      entityStatus,
      soundStatus,
      diagnostics: Object.freeze(diagnostics),
    });
  }

  private scanPoseStillApplies(scanned: MinecraftVisibilityPose): boolean {
    const current = readMinecraftVisibilitySeam(this.owner)?.readPose();
    if (current === null || current === undefined) return false;
    const distance = Math.hypot(
      current.eye.x - scanned.eye.x,
      current.eye.y - scanned.eye.y,
      current.eye.z - scanned.eye.z
    );
    // A dedicated, conservative validity threshold; trigger tuning must not
    // silently loosen how long an old body point stays current.
    if (distance >= 0.5) return false;
    const left = visibilityViewDirection(current.yaw, current.pitch);
    const right = visibilityViewDirection(scanned.yaw, scanned.pitch);
    const dot = Math.max(
      -1,
      Math.min(1, left.x * right.x + left.y * right.y + left.z * right.z)
    );
    return (Math.acos(dot) * 180) / Math.PI < 5;
  }

  private scopeMatches(scope: MinecraftVisibilityScope): boolean {
    const current = readMinecraftVisibilitySeam(this.owner)?.readPose();
    if (current === null || current === undefined) return false;
    return (
      current.scope.ownerId === scope.ownerId &&
      current.scope.worldIdentity === scope.worldIdentity &&
      current.scope.worldGeneration === scope.worldGeneration &&
      current.scope.dimension === scope.dimension &&
      current.scope.sourceEpoch === scope.sourceEpoch &&
      current.scope.environmentRevision === scope.environmentRevision
    );
  }

  readEquipmentSummary(): string | undefined {
    if (this.readHealth().state !== "ready") return undefined;
    try {
      return formatEquipmentSummaryFromSnapshot(
        this.owner.captureSnapshot({ includeNotableBlocks: false })
      );
    } catch {
      return undefined;
    }
  }

  /**
   * Reads bounded entity and sound evidence and the current online peer
   * roster once per Run. It never scans, waits for disk, or mutates the
   * buffers. Stale, out-of-scope, unavailable, and empty evidence is omitted.
   */
  readRunObservations(): readonly AdapterRunObservation[] {
    const summary = this.readPerceptionSummary();
    const observations: AdapterRunObservation[] = [];
    const onlinePlayers = this.owner.readOnlinePlayers?.();
    if (onlinePlayers?.status === "online" && onlinePlayers.totalOtherCount > 0) {
      const more = onlinePlayers.totalOtherCount - onlinePlayers.otherPlayers.length;
      const moreSuffix = more > 0 ? ` (+${more} more)` : "";
      observations.push(
        Object.freeze({
          id: `minecraft:online_players:${onlinePlayers.observedAt}`,
          summary: `Online players on server (${onlinePlayers.totalOtherCount}, excluding self): ${onlinePlayers.otherPlayers.join(", ")}${moreSuffix} (public chat via skill__execute or skill__queue_next: chat.send({ message: "<text>" }))`,
          observedAt: onlinePlayers.observedAt,
          source: MINECRAFT_ADAPTER_ID,
        })
      );
    }
    if (summary.enabled) {
      if (
        (summary.entityStatus === "fresh" ||
          summary.entityStatus === "partial") &&
        summary.entities.length > 0
      ) {
        const coverage =
          summary.entityStatus === "partial" ? " (partial coverage)" : "";
        observations.push(
          Object.freeze({
            id: `minecraft:entities:${summary.capturedAt}`,
            summary: `Seen entities${coverage}: ${summary.entities
              .map(formatEntityObservation)
              .join("; ")}`,
            observedAt: Math.min(
              ...summary.entities.map((entity) => entity.observedAt)
            ),
            source: MINECRAFT_ADAPTER_ID,
          })
        );
      }
      if (summary.soundStatus === "fresh" && this.soundBuffer !== null) {
        const currentKey = this.perceptionScopeKey();
        const salientSounds = this.soundBuffer
          .read()
          .filter(
            (clue) =>
              (currentKey === null || clue.scope === currentKey) &&
              !isLowSalienceSound(clue)
          )
          .slice(0, 3)
          .map((clue) => toPerceptionSummarySound(clue, summary.capturedAt));
        if (salientSounds.length > 0) {
          observations.push(
            Object.freeze({
              id: `minecraft:sounds:${summary.capturedAt}`,
              summary: `Heard protocol sounds: ${salientSounds
                .map(formatSoundObservation)
                .join("; ")}`,
              observedAt:
                summary.capturedAt -
                Math.min(...salientSounds.map((sound) => sound.ageMs)),
              source: MINECRAFT_ADAPTER_ID,
            })
          );
        }
      }
    }
    if (
      this.latestHorizon !== null &&
      this.scopeMatches(this.latestHorizon.scope)
    ) {
      const horizonSummary = formatHorizonObservation(this.latestHorizon.result);
      if (horizonSummary !== null) {
        observations.push(
          Object.freeze({
            id: `minecraft:horizon:${this.latestHorizon.scope.dimension}`,
            summary: horizonSummary,
            observedAt: this.latestHorizon.capturedAt,
            source: MINECRAFT_ADAPTER_ID,
          })
        );
      }
    }
    const spatial = this.spatial;
    if (spatial !== undefined && this.spatialReady && this.connected) {
      const dim = this.owner.readEnvironmentIdentity().dimension;
      if (dim !== "unknown") {
        const spatialSummary = spatial.readSummary(dim);
        const footprints = this.owner.readFootprints();
        const readBlocks: BlockReadSeam = (positions) => ({
          facts: positions.map((position) => {
            const cell = readSpatialVisionCell(spatial, dim, position);
            return cell.observed
              ? { status: "observed", block: cell.state.name }
              : { status: "unobserved", block: null };
          }),
        });
        const pose = footprints.length === 0 ? null : readMinecraftVisibilitySeam(this.owner)?.readPose();
        const livePosition =
          pose == null
            ? undefined
            : {
                x: Math.floor(pose.eye.x),
                y: Math.floor(pose.eye.y - 1.62 + 0.15),
                z: Math.floor(pose.eye.z),
              };
        // Omit shaftProximity to keep minecraft:spatial_memory:${dim} stable for prompt caching as the player moves.
        // Bearings, shaft entrance ranking and distances use the earliest retained visit.
        // minecraft:corridor_exit:${dim} below uses livePosition for underground exit guidance.
        const visitedExtent = summarizeVisitedExtent(footprints, { dimension: dim, readBlocks });
        const hasRecordedMemory =
          visitedExtent !== null ||
          spatialSummary.restoredVoxelBaseline ||
          spatialSummary.stationsAndPlaces > 0 ||
          spatialSummary.containers > 0 ||
          spatialSummary.resources > 0;
        if (spatialSummary.initialized && hasRecordedMemory) {
          const parts: string[] = [];
          if (spatialSummary.restoredVoxelBaseline) {
            parts.push("persisted voxel map restored");
          }
          if (spatialSummary.stationsAndPlaces > 0) {
            parts.push(`${spatialSummary.stationsAndPlaces} stations/places`);
          }
          if (spatialSummary.containers > 0) {
            parts.push(`${spatialSummary.containers} containers`);
          }
          if (spatialSummary.resources > 0) {
            const { resources, topResources = [], distinctResourceLabels = topResources.length } = spatialSummary;
            const extraKinds = distinctResourceLabels - topResources.length;
            const entries = topResources.map(({ label, count }) => `${label}=${count}`);
            if (entries.length > 0 && extraKinds > 0) entries.push(`+${extraKinds} kinds`);
            parts.push(`${resources} resources${entries.length > 0 ? ` [${entries.join(", ")}]` : ""}`);
          }
          if (visitedExtent !== null) {
            parts.push(formatVisitedExtentSummary(visitedExtent));
            if (typeof this.spatial?.hasObservedChunk === "function") {
              const spatial = this.spatial;
              const boxCoverage = summarizeObservedBoxCoverage(
                {
                  minX: visitedExtent.minX,
                  maxX: visitedExtent.maxX,
                  minZ: visitedExtent.minZ,
                  maxZ: visitedExtent.maxZ,
                },
                (cx, cz) => spatial.hasObservedChunk(dim, cx, cz)
              );
              if (boxCoverage !== null && boxCoverage.observedChunks > 0) {
                parts.push(`visited-bbox coverage ~${boxCoverage.bucketedPct}%`);
              }
            }
            const coverageGaps = formatVisitedCoverageGaps(footprints, {
              dimension: dim,
              reference: visitedExtent.reference,
            });
            if (coverageGaps !== null) parts.push(coverageGaps);
            const descentReference = spatialSummary.stableReference ?? visitedExtent.reference;
            const measuredShafts = (() => {
              if (typeof this.spatial?.queryCorridorEntries !== "function") return [];
              try {
                const candidates = this.spatial
                  .queryCorridorEntries({
                    dim,
                    reference: descentReference,
                    minVerticalSpan: 10,
                    limit: 12,
                  })
                  .filter((fact) => isRealDescentCorridor(fact, 10));
                if (candidates.length === 0) return [];
                const checkConnectivity = createCorridorEntryConnectivityChecker(
                  this.spatial,
                  dim,
                  descentReference,
                  { snapAnchorToCorridor: spatialSummary.stableReference !== undefined }
                );
                return candidates
                  .map((fact, index) => ({
                    fact,
                    index,
                    rank: rankCorridorEntryConnectivity(checkConnectivity(fact.entry)),
                  }))
                  .sort((a, b) => a.rank - b.rank || a.index - b.index)
                  .slice(0, 4)
                  .map(({ fact }) => fact);
              } catch {
                return [];
              }
            })();
            if (measuredShafts.length > 0) {
              const formattedShafts = measuredShafts.map(({ entry, bottom, minY, maxY }) => {
                if (bottom === undefined) {
                  return `(${entry.x},${entry.y},${entry.z})->y=${minY}..${maxY}`;
                }
                const kind =
                  Math.hypot(entry.x - bottom.x, entry.z - bottom.z) <= 2 ? "vertical" : "stair";
                return `(${entry.x},${entry.y},${entry.z})->(${bottom.x},${bottom.y},${bottom.z}) [${kind}]`;
              });
              parts.push(`visited descents: ${formattedShafts.join(", ")}`);
            }
            const undergroundVisited = formatUndergroundVisitedSummary(footprints, {
              dimension: dim,
            });
            if (undergroundVisited !== null) parts.push(undergroundVisited);
            const observedBiomes = formatVisitedBiomesSummary(footprints, { dimension: dim });
            if (observedBiomes !== null) parts.push(observedBiomes);
          }
          const freshnessNote = formatSpatialMemoryFreshnessNote(spatialSummary);
          observations.push(
            Object.freeze({
              id: `minecraft:spatial_memory:${dim}`,
              summary: `Spatial memory (${dim}): ${parts.join(", ")} (${freshnessNote}query landmarks/mobs/voxels via resource__query source="spatial" or spatial.query mode="anchors"|"deepest"|"farthest"|"coverage" (2D blank map; omit bounds for symmetric box around center/self))`,
              observedAt: this.clock(),
              source: MINECRAFT_ADAPTER_ID,
            })
          );
          if (dim === "overworld" && visitedExtent !== null && livePosition !== undefined) {
            const corridorExit = resolveConnectedSurfaceExit(footprints, {
              dimension: dim,
              currentPosition: livePosition,
              readBlocks,
            });
            if (corridorExit !== null) {
              const { position: { x, y, z }, horizontalDistance, bearing, verticalDelta } = corridorExit;
              observations.push(Object.freeze({
                id: `minecraft:corridor_exit:${dim}`,
                summary: `current corridor exit @(${x},${y},${z}) ${horizontalDistance}m ${bearing} +${verticalDelta}y`,
                observedAt: this.clock(),
                source: MINECRAFT_ADAPTER_ID,
              }));
            }
          }
        }
        const recentResources =
          typeof spatial.readRecentlyQueriedResources === "function"
            ? spatial.readRecentlyQueriedResources(MAX_RECENT_QUERIED_RESOURCES)
            : [];
        const recentResourcesSummary =
          formatRecentlyQueriedResourcesObservation(recentResources);
        if (recentResourcesSummary !== null) {
          observations.push(
            Object.freeze({
              id: "minecraft:recent_queried_resources",
              summary: recentResourcesSummary,
              observedAt: Math.max(...recentResources.map((entry) => entry.queriedAt)),
              source: MINECRAFT_ADAPTER_ID,
            })
          );
        }
        this.ensureExplosionCratersLoaded();
        if (this.trackedExplosionCraters.length > 0) {
          const reconciled = reconcileExplosionCraters(
            this.trackedExplosionCraters,
            dim,
            readBlocks,
            livePosition === undefined
              ? undefined
              : {
                  actorPosition: {
                    x: Math.floor(livePosition.x),
                    y: Math.floor(livePosition.y),
                    z: Math.floor(livePosition.z),
                  },
                }
          );
          if (reconciled.mutated) {
            this.trackedExplosionCraters = reconciled.retained;
            const craterPath = this.explosionCratersPath();
            if (craterPath !== null) saveExplosionCraters(craterPath, this.trackedExplosionCraters);
          }
          const cratersSummary = formatExplosionCratersObservation(dim, reconciled.active);
          if (cratersSummary !== null) {
            observations.push(
              Object.freeze({
                id: `minecraft:explosion_craters:${dim}`,
                summary: cratersSummary,
                observedAt: Math.max(...reconciled.active.map((entry) => entry.crater.recordedAt)),
                source: MINECRAFT_ADAPTER_ID,
              })
            );
          }
        }
      }
    }
    if (this.connected) {
      const dim = this.owner.readEnvironmentIdentity().dimension;
      if (dim !== "unknown") {
        const storageObs = formatRememberedStorageObservation(
          this.owner.readContainerFacts(),
          dim
        );
        if (storageObs !== null) {
          observations.push(
            Object.freeze({
              id: `minecraft:remembered_storage:${dim}`,
              summary: storageObs.summary,
              observedAt: storageObs.observedAt,
              source: MINECRAFT_ADAPTER_ID,
            })
          );
        }
      }
    }
    return Object.freeze(observations);
  }

  readProgression(): MinecraftProgressionSummary {
    return this.progression.readSummary(this.clock());
  }

  readPerceptionDiagnostics(): MinecraftPerceptionDiagnostics {
    return Object.freeze({
      entitiesEnabled: this.entityOptions !== undefined,
      soundEnabled: this.soundOptions !== undefined,
      entityScheduler: this.entityScheduler?.readDiagnostics() ?? null,
      lastEntityScan: this.lastEntityScan,
      entitySkipped: this.entitySkipped,
      lastEntitySkip: this.lastEntitySkip,
      lastEntityError: this.lastEntityError,
      sound: this.soundBuffer?.readDiagnostics() ?? null,
      lastSoundError: this.lastSoundError,
    });
  }

  readVisibilityDiagnostics(): MinecraftVisibilityHostDiagnostics {
    return Object.freeze({
      enabled: this.visibilityOptions !== undefined,
      scheduler: this.visibilityScheduler?.readDiagnostics() ?? null,
      lastScan: this.lastVisibilityScan,
      lastIngest: this.lastVisibilityIngest,
      lastContext: this.lastVisibilityContext,
      skipped: this.visibilitySkipped,
      lastSkip: this.lastVisibilitySkip,
      lastCheckpoint: this.lastVisibilityCheckpoint,
      lastClose: this.lastVisibilityClose,
      lastError: this.lastVisibilityError,
      lastPersistenceError: this.lastVisibilityPersistenceError,
    });
  }

  openLease(binding: ExecutionBindingRef): AdapterLease {
    if (this.closed) {
      this.closed = false;
      this.buildOwner();
      this.attachPerceptionSignals();
      if (this.spatial === undefined) {
        this.spatial = this.createSpatial(this.owner);
      }
      this.markHealth("connecting");
    }
    this.leaseCount += 1;
    let released = false;
    const host = this;
    const gameAdapterPort: GameAdapterPort = {
      manifest: minecraftAdapterManifest,
      initialize() {
        return host.initialize();
      },
      async getInitialContext() {
        return host.readInitialContext();
      },
      async shutdown() {
        if (released) return;
        released = true;
        await host.releaseLease();
      },
    };
    return {
      gameAdapterPort,
      skillAdapterPort: this.skillPort(binding),
    };
  }

  private skillPort(binding: ExecutionBindingRef): SkillAdapterPort {
    const host = this;
    const current = (): SkillAdapterPort =>
      host.owner.getSkillAdapterPort(binding);
    const initial = current();
    return {
      binding: { ...binding },
      getEnvironment: (signal) => current().getEnvironment(signal),
      getBaseImplementation: (identity) =>
        current().getBaseImplementation(identity),
      ...(initial.validate === undefined
        ? {}
        : { validate: (request) => current().validate!(request) }),
      ...(initial.validateInputs === undefined
        ? {}
        : {
            validateInputs: (request) =>
              current().validateInputs!(request),
          }),
      ...(initial.getOperationStatus === undefined
        ? {}
        : {
            getOperationStatus: (operationId, signal) =>
              current().getOperationStatus!(operationId, signal),
          }),
      ...(initial.subscribeOperationProgress === undefined
        ? {}
        : {
            subscribeOperationProgress: (operationId, listener) =>
              current().subscribeOperationProgress!(operationId, listener),
          }),
      ...(initial.readOperationProgress === undefined
        ? {}
        : {
            readOperationProgress: (request, signal) =>
              current().readOperationProgress!(request, signal),
          }),
      ...(initial.reserveEffect === undefined
        ? {}
        : {
            reserveEffect: (request) => current().reserveEffect!(request),
          }),
      ...(initial.settleEffect === undefined
        ? {}
        : {
            settleEffect: (request) => current().settleEffect!(request),
          }),
    };
  }

  subscribeObservations(
    listener: (batch: WorldObservationBatch) => void
  ): () => void {
    this.observationListeners.add(listener);
    // Reset delta caches so a newly attached subscriber receives the complete
    // baseline snapshot and all known container ledger facts.
    this.publishedObservationSignatures.clear();
    this.syncedWorldContainerFacts.clear();
    this.publishSnapshot(this.owner.captureSnapshot());
    return () => {
      this.observationListeners.delete(listener);
    };
  }

  /**
   * The spatial read window follows the most recently observed feet. A
   * missing or unreadable position leaves the previous anchor unchanged; it
   * never invents a location.
   */
  private updateSpatialAnchor(
    snapshot: ReturnType<MinecraftAdapter["captureSnapshot"]>
  ): void {
    for (const observation of snapshot.observations) {
      if (
        observation.subject.kind !== "self" ||
        observation.property.name !== "self.position" ||
        observation.status !== "observed"
      ) {
        continue;
      }
      const value = observation.value;
      if (
        !isPlainRecord(value) ||
        value.type !== "json" ||
        !isPlainRecord(value.value)
      ) {
        continue;
      }
      const { x, y, z } = value.value;
      if (
        typeof x === "number" &&
        Number.isFinite(x) &&
        typeof y === "number" &&
        Number.isFinite(y) &&
        typeof z === "number" &&
        Number.isFinite(z)
      ) {
        this.spatialFeet = { x, y, z };
        for (const key of this.spatialKeys) {
          this.spatialAnchors.set(key, this.spatialFeet);
        }
        return;
      }
    }
  }

  /**
   * High-churn ephemeral per-entity and per-block observations that belong to
   * in-memory perception and the spatial voxel store rather than the persistent
   * L5 World Model projection table. Summary/durable facts (`self.*`,
   * `inventory.*`, `nearby.summary`, `environment.*`, `container.contents`,
   * `entity.leashed_to`) remain persisted.
   */
  private readonly ephemeralWorldModelProperties: ReadonlySet<string> = new Set([
    "entity.distance",
    "entity.position",
    "entity.type",
    "entity.name",
    "entity.uuid",
    "entity.item",
    "entity.category",
    "view.target_entity",
    "view.target_block",
    "view.target_block_state",
    "world.support_block",
    "world.body_cell_block",
    "block.name",
  ]);

  /**
   * Filters a snapshot down to observations whose value or provenance changed
   * since the last emission so WorldModel does not ingest dozens of identical
   * assertions on every periodic refresh. Emits a single `environment.online_state`
   * heartbeat when an explicit refresh finds zero changed facts.
   */
  private selectDeltaObservations(
    snapshot: ReturnType<MinecraftAdapter["captureSnapshot"]>,
    fullBlockScan: boolean
  ): readonly MinecraftObservation[] {
    const currentObservedKeys = new Set<string>();
    const changed: MinecraftObservation[] = [];
    for (const obs of snapshot.observations) {
      if (obs.status !== "observed" || obs.value === undefined) continue;
      if (this.ephemeralWorldModelProperties.has(obs.property.name)) {
        continue;
      }
      const subject = obs.subject;
      const subjectKey =
        subject.kind === "self"
          ? "self"
          : subject.kind === "world"
            ? "world"
            : subject.kind === "entity"
              ? `entity:${subject.entityId}`
              : `block:${subject.position.x},${subject.position.y},${subject.position.z}`;
      const factKey = `${subjectKey}\0${obs.property.namespace}\0${obs.property.name}`;
      currentObservedKeys.add(factKey);
      const signature = JSON.stringify([
        obs.origin,
        obs.method,
        obs.value,
        obs.derivation ?? null,
      ]);
      if (this.publishedObservationSignatures.get(factKey) !== signature) {
        this.publishedObservationSignatures.set(factKey, signature);
        changed.push(obs);
      }
    }
    if (snapshot.onlineState === "online") {
      for (const key of this.publishedObservationSignatures.keys()) {
        if (currentObservedKeys.has(key)) continue;
        if (
          key.startsWith("self\0minecraft\0inventory.slot.") ||
          key.startsWith("entity:") ||
          (fullBlockScan && key.startsWith("block:"))
        ) {
          this.publishedObservationSignatures.delete(key);
        }
      }
    }
    if (this.publishedObservationSignatures.size > 4_096) {
      for (const key of this.publishedObservationSignatures.keys()) {
        if (!currentObservedKeys.has(key)) {
          this.publishedObservationSignatures.delete(key);
        }
      }
    }
    if (changed.length > 0) return changed;
    const heartbeat = snapshot.observations.find(
      (obs) =>
        obs.status === "observed" &&
        obs.value !== undefined &&
        obs.property.name === "environment.online_state"
    );
    return heartbeat === undefined ? [] : [heartbeat];
  }

  private publishSnapshot(
    snapshot: ReturnType<MinecraftAdapter["captureSnapshot"]>,
    options?: {
      readonly skipSpatialIngest?: boolean;
      readonly fullBlockScan?: boolean;
    }
  ): void {
    this.progression.observeSnapshot(snapshot);
    this.updateSpatialAnchor(snapshot);
    if (
      options?.skipSpatialIngest !== true &&
      this.spatial !== undefined &&
      this.spatialReady &&
      !this.closed &&
      snapshot.onlineState === "online"
    ) {
      const spatial = this.spatial;
      const ingestSeq = ++this.spatialSnapshotIngestSeq;
      void spatial
        .ingestSnapshot(snapshot)
        .then(() => {
          if (
            this.spatial === spatial &&
            this.spatialSnapshotIngestSeq === ingestSeq
          ) {
            this.lastLoggedSpatialIngestError.delete("snapshot");
          }
        })
        .catch((error) => {
          if (this.spatial === spatial) {
            this.recordSpatialIngestError("snapshot", error);
          }
        });
    }
    const worldIdentity = {
      worldId: this.input.worldIdentity.worldId,
      generation: this.input.worldIdentity.generation,
      adapterId: snapshot.sourceId,
    };
    const recordedAt = this.clock();
    const now = Date.now();
    this.lastSnapshotPublishedAt = now;
    // The subscription baseline also refreshes the ledger for new listeners.
    const refreshContainers = options?.fullBlockScan !== false ||
      now - this.lastContainerRefreshAt >= LIGHT_CONTAINER_REFRESH_MS;
    const containerFacts = refreshContainers ? this.owner.readContainerFacts() : [];
    if (refreshContainers) this.lastContainerRefreshAt = now;
    if (this.spatial !== undefined && this.spatialReady && !this.closed) {
      for (const fact of containerFacts) {
        if (fact.stale || fact.fromPriorSession === true) continue;
        const key = `${fact.dimension}:${fact.position.x},${fact.position.y},${fact.position.z}`;
        const prev = this.syncedSpatialContainerFacts.get(key);
        if (prev !== undefined && prev >= fact.observedAt) continue;
        try {
          const report = this.spatial.ingestContainerFact(fact);
          if (report.outcome !== "rejected") {
            this.syncedSpatialContainerFacts.set(key, fact.observedAt);
          }
        } catch {
          // Keep WorldModel delivery intact if spatial anchor sync fails.
        }
      }
    }
    if (this.observationListeners.size === 0) return;
    const freshContainers = containerFacts.filter((fact) => {
      const key = `${fact.dimension}:${fact.position.x},${fact.position.y},${fact.position.z}`;
      const prev = this.syncedWorldContainerFacts.get(key);
      if (prev !== undefined && prev >= fact.observedAt) return false;
      this.syncedWorldContainerFacts.set(key, fact.observedAt);
      return true;
    });
    const deltaObservations = this.selectDeltaObservations(
      snapshot,
      options?.fullBlockScan === true
    );
    const batches =
      deltaObservations.length === 0
        ? []
        : mapMinecraftSnapshotToBatches(
            { ...snapshot, observations: deltaObservations },
            {
              world: worldIdentity,
              recordedAt,
            }
          );
    const containerBatches =
      freshContainers.length === 0
        ? []
        : mapContainerFactsToBatches(freshContainers, {
            world: worldIdentity,
            recordedAt,
          });
    for (const batch of [...batches, ...containerBatches]) {
      for (const listener of this.observationListeners) {
        listener(batch);
      }
    }
  }

  readInitialContext(): AdapterInitialContext {
    const version = this.owner.readEnvironmentIdentity().gameVersion.value;
    return {
      summary: `Minecraft Java Edition ${version} (Overworld Y=-64..319, deepslate below Y=0; authoritative game mechanics and operation manuals are queryable via resource__query(source="knowledge")).`,
      gameVersion: version,
    };
  }

  async readEnvironmentIdentity(): Promise<AdapterEnvironmentFacts> {
    const identity = this.owner.readEnvironmentIdentity();
    const sourceEpoch =
      this.owner.eventSource.capabilities?.sourceEpoch ??
      String(this.currentEpoch);
    const nextKeys = [
      spatialAnchorKey({
        sourceId: MINECRAFT_ADAPTER_ID,
        sourceEpoch,
        worldId: this.input.worldIdentity.worldId,
        generation: this.input.worldIdentity.generation,
      }),
      ...(this.spatial === undefined
        ? []
        : [
            spatialAnchorKey({
              sourceId: MINECRAFT_ADAPTER_ID,
              sourceEpoch: String(identity.sourceEpoch),
              worldId: this.input.worldIdentity.worldId,
              generation: this.input.worldIdentity.generation,
            }),
          ]),
    ];
    for (const oldKey of this.spatialKeys) {
      if (!nextKeys.includes(oldKey)) {
        this.spatialAnchors.delete(oldKey);
      }
    }
    this.spatialKeys = [...new Set(nextKeys)];
    if (this.spatialFeet === null && this.connected) {
      this.updateSpatialAnchor(
        this.owner.captureSnapshot({ includeNotableBlocks: false })
      );
    }
    if (this.spatialFeet !== null) {
      for (const key of this.spatialKeys) {
        this.spatialAnchors.set(key, this.spatialFeet);
      }
    }
    return Object.assign(
      {
        world: { ...this.input.worldIdentity },
        adapterId: MINECRAFT_ADAPTER_ID,
        gameId: MINECRAFT_GAME_ID,
        gameVersion: identity.gameVersion.value,
        environmentRevision: identity.environmentRevision,
        // The composition binds its spatial space to this dimension. Report it
        // only when the connection actually observed one: "unknown" is missing
        // evidence, not a dimension, and must not be fabricated as a space.
        ...(identity.dimension === "unknown"
          ? {}
          : { dimension: identity.dimension }),
        // The fencing token is the owner's compound source epoch (it includes
        // the owner token), matching what the event source advertises.
        sourceEpoch,
        // The adapter's spatial store fences reads with the numeric owner epoch
        // inside the compound event token; composition uses this only for P7.
        // Without an observed space there is no scope to describe.
        ...(this.spatial === undefined || identity.dimension === "unknown"
          ? {}
          : { spatialSourceEpoch: String(identity.sourceEpoch) }),
        // P2: name the avatar subject and the observable world-fact properties
        // for the generic snapshot slots. Composition forwards this declaration;
        // Core renders only these slots and omits any missing fact.
        stateSnapshot: {
          selfSubject: { kind: "object" as const, id: "minecraft:player" },
          fields: Object.assign(
            {
              position: "self.position",
              dimension: "environment.dimension",
              health: "self.health",
              food: "self.food",
              held: "self.held_item_summary",
              inventory: "inventory.summary",
              nearby: "nearby.summary",
            },
            { status: "self.status_summary" }
          ),
        },
      },
      { resourceMetrics: this.owner.readResourceMetrics() }
    );
  }

  readHealth(): AdapterHealth {
    return { ...this.health };
  }
}

function connectionSchema(): Readonly<Record<string, unknown>> {
  return {
    type: "object",
    properties: {
      host: { type: "string", minLength: 1 },
      port: { type: "integer", minimum: 1, maximum: 65_535 },
      username: { type: "string", minLength: 1 },
      version: { type: "string", minLength: 1 },
      observerEnabled: {
        type: "boolean",
        title: "Observer Enabled",
        description:
          "Opt-in switch to expose the read-only Mineflayer observer seam (e.g. CurioObserver / live bridge).",
        default: false,
      },
      observerHost: {
        type: "string",
        title: "Observer Host",
        description:
          "Optional loopback bind host for the observer endpoint (127.0.0.1, localhost, or ::1).",
        minLength: 1,
      },
      observerPort: {
        type: "integer",
        title: "Observer Port",
        description:
          "Optional local TCP port (1..65535) for the read-only observer endpoint.",
        minimum: 1,
        maximum: 65_535,
      },
    },
    required: ["host", "port", "username", "version"],
    additionalProperties: false,
  };
}

/**
 * Builds the statically linked Minecraft module. `options` is for deployment
 * wiring and tests; it never changes the contract or the asset identity.
 */
export function createMinecraftAdapterModule(
  options: MinecraftAdapterModuleOptions = {}
): GameAdapterModule {
  const spatial = options.spatial !== false;
  const visibility = resolveVisibilityModuleOptions(options.visibility);
  if (visibility !== undefined && !spatial) {
    throw new TypeError("visibility requires the spatial backend");
  }
  const entities = resolveEntityModuleOptions(options.entities);
  const sound = resolveSoundModuleOptions(options.sound);
  const spatialAnchors = new Map<string, SpatialFeet>();
  return {
    descriptor: {
      moduleId: MINECRAFT_MODULE_ID,
      runtimeVersion: MINECRAFT_RUNTIME_VERSION,
      adapterId: MINECRAFT_ADAPTER_ID,
      gameId: MINECRAFT_GAME_ID,
    },
    // The loader reads `packageRoot/ludens.game.json`, hashes the parent
    // package.json, and resolves every declared asset path under packageRoot.
    // The declaration asset therefore lives in `assets/` with paths relative
    // to it.
    packageRoot: new URL("../assets/", import.meta.url),
    capabilities: {
      supported: [
        "skill",
        "observation",
        "event",
        ...(spatial ? ["spatial"] : []),
      ],
      unsupported: ["clock", ...(spatial ? [] : ["spatial"])],
    },
    connectionSchema: connectionSchema(),
    // Data-only F3a signal: a death is a severe setback. It supplies no
    // lesson, no skill, and no next action.
    learningSignals: [
      {
        eventType: "player.death",
        category: "setback",
        severity: "severe",
      },
    ],
    reflexDomain: {
      ...MINECRAFT_REFLEX_DOMAIN_SPEC,
      readEquipmentSummary: (host) =>
        host instanceof Host ? host.readEquipmentSummary() : undefined,
    },
    ...(spatial
      ? {
          blueprintDesign: MINECRAFT_BLUEPRINT_DESIGN_SPEC,
          spatialFor: ({
            environment,
            dimension,
          }: {
            readonly environment: {
              readonly sourceId: string;
              readonly sourceEpoch: string;
              readonly worldId: string;
              readonly generation: string;
            };
            readonly dimension?: string;
          }): (AdapterSpatialOptions & {
            readonly recallVocabulary?: readonly MinecraftSpatialRecallConcept[];
            readonly nonStandableMaterials?: readonly string[];
            readonly coverageQueryNote?: string;
          }) | undefined => {
            if (dimension === undefined) return undefined;
            const frameRef = spatialFrameRef();
            const feet = spatialAnchors.get(spatialAnchorKey(environment)) ?? null;
            const window =
              options.spatialReadWindow ??
              (feet === null
                ? DEFAULT_SPATIAL_READ_WINDOW
                : DEFAULT_RELATIVE_SPATIAL_READ_WINDOW);
            return {
              space: {
                spaceId: dimension,
                representation: "voxel-3d",
                frameRef,
              },
              target: {
                kind: "metric-window",
                bounds: spatialWindowBounds(
                  window,
                  feet,
                  frameRef
                ),
              },
              sourceProviderId: MINECRAFT_SPATIAL_PROVIDER_ID,
              recallVocabulary: MINECRAFT_SPATIAL_RECALL_VOCABULARY,
              nonStandableMaterials: MINECRAFT_NON_STANDABLE_SPATIAL_MATERIALS,
              coverageQueryNote:
                'For macro 2D chunk coverage and blank gaps across a dimension, use spatial.query(mode="coverage").',
            };
          },
        }
      : {}),
    async createHost(input: AdapterHostInput): Promise<GameAdapterHost> {
      return new Host(
        input,
        readMinecraftModuleConnection(input.connection),
        options,
        visibility,
        entities,
        sound,
        spatialAnchors
      );
    },
  };
}

/** The production module used by a static deployment catalog. */
export const minecraftAdapterModule: GameAdapterModule =
  createMinecraftAdapterModule();
