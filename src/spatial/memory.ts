/**
 * Minecraft-owned lifecycle and `SpatialFactsPort` implementation.
 *
 * Construction performs no I/O. `initialize()` explicitly opens the SQLite
 * spatial session; `checkpoint()` is the only save trigger; `close()` reports
 * an unconfirmed or dirty shutdown instead of claiming success. The same
 * owner ingests B04/B05/B07 evidence and serves bounded read-only facts.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  blockToSection,
  type ChangeReport,
  type ContainerAnchorFact,
  type CorridorPruneOptions,
  type CorridorPruneResult,
  type FactPage,
  type Observation,
  type ObservationGap,
  type PlaceFact,
  type ResidencyLimits,
  type SectionKey,
} from "@ludensagent/minecraft-3d-memory";
import {
  openSpatialSession,
  WorkingSetManager,
  type CloseResult,
  type SnapshotLimits,
  type SpatialCheckpointResult,
  type SpatialSession,
} from "@ludensagent/minecraft-3d-memory/storage/sqlite";
import { spatialScopeKey } from "@ludensagent/cognitive-resources/spatial/contracts";
import type { ResourceDiagnostics } from "@ludensagent/cognitive-resources/contracts";
import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts/errors";
import { assertSpatialBinding, SPATIAL_ANCHOR_FACT_KEYS, SPATIAL_ANCHOR_SEARCH_RESULT_KEYS } from "@ludensagent/cognitive-resources/spatial/contracts";
import type {
  SpatialAnchorFact,
  SpatialAnchorOrigin,
  SpatialAnchorSearchQuery,
  SpatialAnchorSearchResult,
  SpatialChangeBatch,
  SpatialChangeListener,
  SpatialDescribeQuery,
  SpatialDescribeResult,
  SpatialFactsContext,
  SpatialFactsPort,
  SpatialReadLimits,
  SpatialReadWindowQuery,
  SpatialReadWindowResult,
  SpatialScope,
  SpatialSpaceDescription,
  SpatialSubscription,
  SpatialValidateRefsQuery,
  SpatialValidateRefsResult,
  SpatialWorldBinding,
} from "@ludensagent/cognitive-resources/spatial/contracts";
import { countAnchorLabels, type MinecraftSpatialAnchorCount } from "./anchor-counts.ts";
import { CLIMBABLE_BLOCK_NAMES } from "../navigation/rules.ts";
import { ResourcePatchIndex, type ResourceCellSyncInput } from "./resource-patches.ts";
import {
  expandSpatialAnchorTokens,
  hasExplicitTrackedMobToken,
  isContainerAnchorBlock,
  isExplicitStructuralBulkQuery,
  isPlaceFixtureBlock,
  isResourceAnchorBlock,
  isTrackedMobSpecies,
  matchesSpatialFortressQuery,
  matchesSpatialMobOverviewQuery,
  matchesSpatialShaftQuery,
  matchesSpatialStairLandmarkQuery,
  matchesSpatialTopologyOrWaypointQuery,
  STATION_BLOCKS,
  stripSpatialCoordinateClauses,
  STRUCTURAL_BULK_RESOURCE_BLOCKS,
} from "./semantics.ts";
import {
  createRecentQueriedResourceStore,
  isRecordableResourceQuery,
  MAX_RECENT_QUERIED_RESOURCES,
  type MinecraftRecentlyQueriedResource,
} from "./recent-queried-resources.ts";
import {
  createPartitionSummaryIndex,
  type MinecraftReadPartitionSummariesQuery,
  type MinecraftReadPartitionSummariesResult,
  type MinecraftSpatialPartitionSummary,
} from "./partition-summaries.ts";

export type { MinecraftRecentlyQueriedResource } from "./recent-queried-resources.ts";
export type {
  MinecraftReadPartitionSummariesQuery,
  MinecraftReadPartitionSummariesResult,
  MinecraftSpatialPartitionSummary,
} from "./partition-summaries.ts";

export type {
  SpatialAnchorFact,
  SpatialAnchorSearchQuery,
  SpatialAnchorSearchResult,
} from "@ludensagent/cognitive-resources/spatial/contracts";

export interface MinecraftSpatialAnchorSearchQuery extends SpatialAnchorSearchQuery {
  readonly category?: "all" | "station" | "container" | "resource" | "place";
  readonly maxDistance?: number;
  readonly minCount?: number;
}

export interface MinecraftSpatialAnchorFact extends SpatialAnchorFact {
  readonly approximateRadius?: number;
  readonly observedCount?: number;
  readonly patchCount?: number;
  readonly span?: readonly [number, number, number];
}

export interface MinecraftSpatialAnchorSearchResult extends SpatialAnchorSearchResult {
  readonly anchors: readonly MinecraftSpatialAnchorFact[];
  readonly totalMatched?: number;
  readonly labelCounts?: readonly MinecraftSpatialAnchorCount[];
  readonly preFiltered?: boolean;
}

/**
 * One observed `end_crystal` entity remembered as a place anchor. The crystal
 * is an entity, not a block; only its observed position and time are facts.
 */
export interface MinecraftRememberedEndCrystal {
  readonly position: MinecraftBlockPosition;
  readonly observedAt: number;
  readonly note?: string;
}

export type MinecraftSpatialMarkPlaceAction = "set" | "remove";

export interface MinecraftSpatialMarkPlaceWriteRequest {
  readonly dim: string;
  readonly name: string;
  readonly action: MinecraftSpatialMarkPlaceAction;
  readonly position?: MinecraftBlockPosition;
  readonly note?: string;
  readonly observedAt?: number;
}

export interface MinecraftSpatialMarkPlaceWriteResult {
  readonly outcome: "created" | "updated" | "removed" | "not_found";
  readonly id: string;
  readonly name: string;
  readonly dimension: string;
  readonly position: MinecraftBlockPosition | null;
  readonly note: string | null;
  readonly observedAt: number;
  readonly persisted: boolean;
}

export interface MinecraftSpatialMemorySummary {
  readonly initialized: boolean;
  readonly dim: string;
  readonly residentSections: number;
  readonly restoredVoxelBaseline: boolean;
  readonly stationsAndPlaces: number;
  readonly containers: number;
  readonly resources: number;
  readonly topResources?: readonly { readonly label: string; readonly count: number }[];
  readonly distinctResourceLabels?: number;
  readonly hasRestoredFacts: boolean;
  readonly staleRestoredEvidence?: boolean;
  /** Prompt-cache-stable hub anchor (bed or portal) for this dimension, when recorded. */
  readonly stableReference?: MinecraftBlockPosition;
}
import { SPATIAL_FACTS_LIMITS } from "@ludensagent/cognitive-resources/spatial/contracts";

import type { MinecraftActionResult } from "../actions/types.ts";
import { createLedgerFileWriter } from "../inventory/ledger.ts";
import type { MinecraftContainerFact } from "../inventory/types.ts";
import type { MinecraftBlockPosition, MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import {
  resolveConnectedShaftWaypoints,
  isSealedVerticalStep,
  summarizeVisitedDecks,
  summarizeVisitedExtent,
  type BlockReadSeam,
  type MinecraftFootprintFact,
} from "./footprints.ts";
import {
  actionEnvelopeProblem,
  blockStateOfSample,
  containerEnvelopeProblem,
  isKnownDimension,
  mapActionResult,
  mapContainerFact,
  integerPosition,
  isAirName,
  mapSnapshotObservations,
  normalizeProperties,
  RejectionCollector,
  snapshotEnvelopeProblem,
  type EnvelopeProblem,
  type SpatialMappingContext,
} from "./ingest.ts";
import {
  probeRouteFrontier,
  prepareRouteSections,
  recordMeasuredStance,
  searchRouteCandidate,
  verifyRouteTransition,
} from "./navigation.ts";
import type {
  MinecraftNavigationSpatialPort,
  MinecraftRouteFrontierRequest,
  MinecraftRouteFrontierResult,
  MinecraftRoutePreparation,
  MinecraftRouteSearchRequest,
  MinecraftRouteSearchResult,
  MinecraftRouteSectionKey,
  MinecraftRouteTransitionRequest,
  MinecraftRouteTransitionVerdict,
  MinecraftRouteVec3,
} from "./navigation-types.ts";
import {
  readMetricWindow,
  readTopologyNeighborhood,
  type SpatialReadRuntime,
} from "./read.ts";
import {
  assertSupportedRuntime,
  createSpatialScope,
  createSpatialWorldBinding,
  defaultSessionId,
  resolveSpatialConfig,
  scopeMatches,
  SPATIAL_REPRESENTATION,
  spatialFrame,
} from "./scope.ts";
import {
  MINECRAFT_SPATIAL_BACKEND,
  MinecraftSpatialError,
  type MinecraftSpatialContainerAnchorPage,
  type MinecraftSpatialContainerIngestReport,
  type MinecraftSpatialDiagnostics,
  type MinecraftSpatialIngestRejectionCode,
  type MinecraftSpatialIngestReport,
  type MinecraftSpatialMemoryConfig,
  type MinecraftSpatialVisionAir,
  type MinecraftSpatialVisionBatch,
  type MinecraftSpatialVisionIngestReport,
  type MinecraftSpatialVisionSurface,
  type ResolvedSpatialConfig,
} from "./types.ts";
import { validateSpatialRefs } from "./validate.ts";

const MAX_PENDING_INGESTIONS = 16;
const MAX_CHANGE_QUEUE = 256;
const MAX_CHANGE_BATCH_ITEMS = SPATIAL_FACTS_LIMITS.maxChangeBatchItems;
const CONTRACT_VERSION = "0.2.0";

const EMPTY_DIAGNOSTICS: ResourceDiagnostics = Object.freeze({
  completeness: "complete",
  failedProviderIds: Object.freeze([]) as readonly string[],
  notQueriedProviderIds: Object.freeze([]) as readonly string[],
  truncated: false,
  issues: Object.freeze([]),
});

type Lifecycle = "idle" | "starting" | "open" | "closing" | "closed";

export interface MinecraftSpatialActionIngestOptions {
  /** Durable B06 operation id; only a confirmed effect is correlated with it. */
  readonly operationId?: string;
}

export interface MinecraftSpatialMemory extends SpatialFactsPort {
  initialize(): Promise<void>;
  /** Explicit persistence boundary. Never called implicitly. */
  checkpoint(): Promise<SpatialCheckpointResult>;
  close(): Promise<CloseResult>;
  /** Trusted scope for composition; not a second contract. */
  createScope(spaceId: string): SpatialScope;
  createWorldBinding(): SpatialWorldBinding;
  /**
   * Explicitly advance the connection incarnation after a reconnect. The
   * persistent map is retained; observations from the old epoch are rejected.
   */
  bindSourceEpoch(sourceEpoch: number): void;
  ingestSnapshot(snapshot: MinecraftObservationSnapshot): Promise<MinecraftSpatialIngestReport>;
  ingestActionResult(
    result: MinecraftActionResult,
    options?: MinecraftSpatialActionIngestOptions
  ): Promise<MinecraftSpatialIngestReport>;
  ingestContainerFact(fact: MinecraftContainerFact): MinecraftSpatialContainerIngestReport;
  /** Bounded host-led container shell anchors; contents are not stored. */
  readContainerAnchors(options?: {
    readonly dim?: string;
    readonly limit?: number;
    readonly after?: string;
  }): MinecraftSpatialContainerAnchorPage;
  readDiagnostics(): MinecraftSpatialDiagnostics;
  /** Lightweight synchronous summary of recorded spatial memory for one dimension. */
  readSummary(dim: string): MinecraftSpatialMemorySummary;
  /** Most-recently-queried active resource anchors across dimensions (newest first, up to `limit`, default 5). */
  readRecentlyQueriedResources(limit?: number): readonly MinecraftRecentlyQueriedResource[];
  /** Reads up to 4096 distinct in-memory stance cells in one dimension, oldest to newest. */
  readVisitedSpatialCells(spaceId?: string): readonly (readonly [number, number, number])[];
  /**
   * Read-only chunk-level check over resident and committed voxel sections for
   * whether any vertical section in `(cx, cz)` has observed evidence in `dim`.
   */
  hasObservedChunk(dim: string, cx: number, cz: number): boolean;
  /** B09: bounded candidate search on this owner's map; never executable. */
  searchRouteCandidate(
    request: MinecraftRouteSearchRequest
  ): Promise<MinecraftRouteSearchResult>;
  /** Resolves visited shaft relay stances using resident block evidence. */
  readonly resolveShaftWaypoints: NonNullable<MinecraftNavigationSpatialPort["resolveShaftWaypoints"]>;
  /** B09: current-evidence verification for one declared transition. */
  verifyRouteTransition(
    request: MinecraftRouteTransitionRequest
  ): Promise<MinecraftRouteTransitionVerdict>;
  /** B09: bounded unknown-frontier probe inside a frozen corridor. */
  probeRouteFrontier(
    request: MinecraftRouteFrontierRequest
  ): Promise<MinecraftRouteFrontierResult>;
  /** B09: bounded section preparation with every lease released. */
  prepareRouteSections(
    sections: readonly MinecraftRouteSectionKey[],
    signal?: AbortSignal
  ): Promise<MinecraftRoutePreparation>;
  /** B09: marks only a measured stance, never a route candidate. */
  recordMeasuredStance(
    position: MinecraftRouteVec3,
    dim: string
  ): { readonly recorded: boolean; readonly reason: string | null };
  /** Measured corridor relays over grounded walking transitions (read-only hint). */
  readonly resolveCorridorRelays: NonNullable<MinecraftNavigationSpatialPort["resolveCorridorRelays"]>;
  /** Feeds one failed directed corridor segment back to the lattice. */
  reportCorridorSegmentBlocked: NonNullable<MinecraftNavigationSpatialPort["reportCorridorSegmentBlocked"]>;
  /** Records one gated, measured grounded walking transition. */
  recordCorridorTransition: NonNullable<MinecraftNavigationSpatialPort["recordCorridorTransition"]>;
  /** Read-only traversed vertical shaft/corridor entries. */
  queryCorridorEntries: NonNullable<MinecraftNavigationSpatialPort["queryCorridorEntries"]>;
  /** Read-only nearest traversed corridor point. */
  queryNearestCorridor: NonNullable<MinecraftNavigationSpatialPort["queryNearestCorridor"]>;
  /**
   * Topology-safe expiration of single-visit non-doorway corridor buckets.
   * Returns `null` when spatial memory is not open.
   */
  pruneCorridorLattice(options?: CorridorPruneOptions): CorridorPruneResult | null;
  /** Cross-distance lookup of remembered stations, places, containers, and resources. */
  searchAnchors(
    query: MinecraftSpatialAnchorSearchQuery,
    context: SpatialFactsContext
  ): Promise<MinecraftSpatialAnchorSearchResult>;
  /** Bounded read of coarse observed partition summaries for game-agnostic L5.4 recall. */
  readPartitionSummaries(
    query: MinecraftReadPartitionSummariesQuery,
    context: SpatialFactsContext
  ): Promise<MinecraftReadPartitionSummariesResult>;
  /** Agent-authored named waypoint persistence in the spatial facts store. */
  markPlace(
    request: MinecraftSpatialMarkPlaceWriteRequest
  ): Promise<MinecraftSpatialMarkPlaceWriteResult>;
  /** Synchronous read of remembered (active) `end_crystal` anchors in one dimension. */
  listRememberedEndCrystals(dim: string): readonly MinecraftRememberedEndCrystal[];
  /**
   * Mark remembered `end_crystal` anchors near a destroyed crystal as gone.
   * Returns true when at least one record was marked gone.
   */
  markEndCrystalGone(
    dim: string,
    position: MinecraftBlockPosition,
    observedAt?: number
  ): Promise<boolean>;
  /** Synchronous species counts of remembered (active) tracked mobs in one dimension. */
  summarizeTrackedMobs(dim: string): readonly MinecraftSpatialAnchorCount[];
  /**
   * Immediately mark a tracked mob record as gone (e.g. after a confirmed kill).
   * Matches by permanent Minecraft entity `uuid` across dimensions or by active
   * session `entityId` in `dim`. Returns true when at least one record changed.
   */
  markTrackedMobGone(
    dim: string,
    target: {
      readonly uuid?: string;
      readonly entityId?: string;
    },
    observedAt?: number
  ): Promise<boolean>;
  /** Read-only check of whether a cell currently holds an Agent-placed block. */
  isCellAgentPlaced(
    dim: string,
    position: MinecraftBlockPosition,
    expectedBlock?: string
  ): boolean;
}

/** Package-internal readback for a cell's vision evidence (verification/diagnostics). */
export type MinecraftSpatialVisionCellEvidence =
  | { readonly observed: false }
  | {
      readonly observed: true;
      readonly state: {
        readonly name: string;
        readonly properties: Readonly<Record<string, string>>;
      };
      readonly stateComplete: boolean;
      readonly evidence: string;
      readonly source: string;
      readonly freshness: string;
      readonly sessionCurrent: boolean;
      readonly observedAt: number;
    };

interface MinecraftSpatialVisionSeam {
  ingestVisionBatch(
    batch: MinecraftSpatialVisionBatch
  ): Promise<MinecraftSpatialVisionIngestReport>;
  bindSourceContext(
    sourceEpoch: number,
    environmentRevision: string,
    dimension: string
  ): void;
  readCellEvidence(
    dim: string,
    position: MinecraftSpatialVisionSurface["position"]
  ): MinecraftSpatialVisionCellEvidence;
}

const visionSeams = new WeakMap<object, MinecraftSpatialVisionSeam>();

function emptyVisionReport(
  code: MinecraftSpatialIngestRejectionCode,
  detail: string
): MinecraftSpatialVisionIngestReport {
  return Object.freeze({
    accepted: 0,
    superseded: 0,
    attempted: 0,
    rejected: 1,
    rejections: Object.freeze([Object.freeze({ code, detail, count: 1 })]),
    changedSections: 0,
    changedCells: 0,
    insertedCells: 0,
    gaps: 0,
    ok: false,
    surfacesAccepted: 0,
    airAccepted: 0,
    airSkipped: 0,
    surfaceOverflow: 0,
    airOverflow: 0,
  });
}

/**
 * Package-internal Host seam for bounded visibility evidence. It reuses the
 * serialized ingest queue and the real backend, updates only occupied resident
 * cells with air, and never advances the source epoch. It is not part of the
 * public `MinecraftSpatialMemory` contract or the `./spatial` entry.
 */
export function ingestVisionBatch(
  memory: MinecraftSpatialMemory,
  batch: MinecraftSpatialVisionBatch
): Promise<MinecraftSpatialVisionIngestReport> {
  const seam = visionSeams.get(memory);
  if (seam === undefined) {
    return Promise.resolve(
      emptyVisionReport("not_initialized", "memory has no vision seam")
    );
  }
  return seam.ingestVisionBatch(batch);
}

/** Package-internal binding of the current owner epoch/revision/dimension. */
export function bindSpatialSourceContext(
  memory: MinecraftSpatialMemory,
  sourceEpoch: number,
  environmentRevision: string,
  dimension: string
): void {
  visionSeams
    .get(memory)
    ?.bindSourceContext(sourceEpoch, environmentRevision, dimension);
}

/** Package-internal evidence read used to verify the stored source/time. */
export function readSpatialVisionCell(
  memory: MinecraftSpatialMemory,
  dim: string,
  position: MinecraftSpatialVisionSurface["position"]
): MinecraftSpatialVisionCellEvidence {
  return (
    visionSeams.get(memory)?.readCellEvidence(dim, position) ?? {
      observed: false,
    }
  );
}

interface SubscriptionEntry {
  readonly token: symbol;
  readonly spaceId: string;
  readonly listener: SpatialChangeListener;
}

function emptyReport(
  code: Parameters<RejectionCollector["add"]>[0],
  detail: string
): MinecraftSpatialIngestReport {
  return Object.freeze({
    accepted: 0,
    superseded: 0,
    attempted: 0,
    rejected: 1,
    rejections: Object.freeze([Object.freeze({ code, detail, count: 1 })]),
    changedSections: 0,
    changedCells: 0,
    insertedCells: 0,
    gaps: 0,
    ok: false,
  });
}

function clampi(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function coordinateKey({ x, y, z }: MinecraftBlockPosition): string {
  return `${x},${y},${z}`;
}

/**
 * The corridor lattice keys per bare dimension name. Adapter evidence uses the
 * same normalization for recording, relays and read-only entry queries so a
 * `minecraft:overworld` caller and an `overworld` caller share one lattice.
 */
function corridorDimension(dim: string): string | null {
  const normalized = dim.trim().toLowerCase().replace(/^minecraft:/, "");
  return normalized.length === 0 || normalized.includes(":") ? null : normalized;
}

/** Corridor lattice positions are integer block coordinates. */
function corridorBlockPoint(position: MinecraftRouteVec3): MinecraftRouteVec3 {
  return {
    x: Math.floor(position.x),
    y: Math.floor(position.y),
    z: Math.floor(position.z),
  };
}

interface ObservedEndCrystalFact {
  readonly position: MinecraftBlockPosition;
  readonly barrier: { readonly label: string; readonly position: MinecraftBlockPosition } | null;
}

function blockPositionOf(value: unknown): MinecraftBlockPosition | null {
  if (typeof value !== "object" || value === null) return null;
  const { x, y, z } = value as Record<string, unknown>;
  if (
    typeof x !== "number" || !Number.isFinite(x) ||
    typeof y !== "number" || !Number.isFinite(y) ||
    typeof z !== "number" || !Number.isFinite(z)
  ) {
    return null;
  }
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function barrierOf(value: unknown): ObservedEndCrystalFact["barrier"] {
  if (typeof value !== "object" || value === null) return null;
  const { label, position } = value as Record<string, unknown>;
  if (typeof label !== "string" || label.length === 0) return null;
  const pos = blockPositionOf(position);
  return pos === null ? null : { label, position: pos };
}

/** Pairs observed `entity.<id>.name` / `.position` / `.barrier` samples into crystals. */
function observedEndCrystals(snapshot: MinecraftObservationSnapshot): readonly ObservedEndCrystalFact[] {
  const names = new Map<string, string>();
  for (const sample of snapshot.observations) {
    if (sample.status !== "observed" || sample.property.name !== "entity.name") continue;
    if (sample.subject.kind !== "entity" || sample.value?.type !== "string") continue;
    names.set(
      sample.subject.entityId,
      sample.value.value.toLowerCase().replace(/^minecraft:/, "")
    );
  }
  const positions = new Map<string, MinecraftBlockPosition>();
  const barriers = new Map<string, NonNullable<ObservedEndCrystalFact["barrier"]>>();
  for (const sample of snapshot.observations) {
    if (sample.subject.kind !== "entity" || sample.status !== "observed") continue;
    const name = names.get(sample.subject.entityId);
    if (name !== "end_crystal" && name !== "ender_crystal") continue;
    const value = sample.value;
    if (value === undefined || value.type !== "json") continue;
    if (sample.property.name === "entity.position" && value.schemaId === "minecraft.vec3.v1") {
      const position = blockPositionOf(value.value);
      if (position !== null) positions.set(sample.subject.entityId, position);
    } else if (sample.property.name === "entity.barrier" && value.schemaId === "minecraft.entity_barrier.v1") {
      const barrier = barrierOf(value.value);
      if (barrier !== null) barriers.set(sample.subject.entityId, barrier);
    }
  }
  return [...positions].map(([entityId, position]) => ({
    position,
    barrier: barriers.get(entityId) ?? null,
  }));
}

interface ObservedEntityWithUuid {
  readonly entityId: string;
  readonly uuid: string;
  readonly name: string;
  readonly position: MinecraftBlockPosition | null;
}

const TRACKED_MOB_NOTE = "last-seen mobile entity (verify live upon arrival)";
const TRACKED_MOB_HEARTBEAT_MS = 15_000;
const TRACKED_MOB_MAX_GONE_RETENTION = 64;
const TRACKED_MOB_MAX_VERIFY_RADIUS = 12;
const TRACKED_MOB_MAX_VERIFY_DY = 6;
const TRACKED_MOB_MISS_THRESHOLD = 2;

const SIGHTLINE_TRANSPARENT_BLOCKS: ReadonlySet<string> = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "flowing_water",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "snow",
  "vine",
  "sugar_cane",
  "seagrass",
  "tall_seagrass",
  "kelp",
  "kelp_plant",
  "lily_pad",
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
  "redstone_torch",
  "redstone_wall_torch",
  "lantern",
  "soul_lantern",
  "glass",
  "glass_pane",
  "iron_bars",
  "dandelion",
  "poppy",
  "blue_orchid",
  "allium",
  "azure_bluet",
  "oxeye_daisy",
  "cornflower",
  "lily_of_the_valley",
  "wither_rose",
  "sunflower",
  "lilac",
  "rose_bush",
  "peony",
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "sweet_berry_bush",
  "rail",
  "powered_rail",
  "detector_rail",
  "activator_rail",
  "ladder",
  "cobweb",
]);

function isSightlineTransparentBlock(rawName: string): boolean {
  const bare = rawName.toLowerCase().replace(/^minecraft:/, "");
  if (SIGHTLINE_TRANSPARENT_BLOCKS.has(bare)) return true;
  return (
    bare.endsWith("_fence") ||
    bare.endsWith("_fence_gate") ||
    bare.endsWith("_glass") ||
    bare.endsWith("_glass_pane") ||
    bare.endsWith("_leaves") ||
    bare.endsWith("_carpet") ||
    bare.endsWith("_pressure_plate") ||
    bare.endsWith("_sapling") ||
    bare.endsWith("_tulip") ||
    bare.endsWith("_sign") ||
    bare.endsWith("_banner")
  );
}

function normalizeEntityUuid(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  return normalized.length > 0 && normalized.length <= 64 ? normalized : null;
}

/** Extracts observed entities that carry a permanent Minecraft UUID, plus total observed entity count. */
function observedEntitiesWithUuid(snapshot: MinecraftObservationSnapshot): {
  readonly entities: readonly ObservedEntityWithUuid[];
  readonly totalObservedEntities: number;
  readonly selfFeet: { readonly x: number; readonly y: number; readonly z: number } | null;
} {
  const names = new Map<string, string>();
  const uuids = new Map<string, string>();
  const positions = new Map<string, MinecraftBlockPosition>();
  const entityIds = new Set<string>();
  let selfFeet: { readonly x: number; readonly y: number; readonly z: number } | null = null;

  for (const sample of snapshot.observations) {
    if (sample.status !== "observed") continue;
    if (
      sample.subject.kind === "self" &&
      sample.property.name === "self.position" &&
      sample.value?.type === "json" &&
      sample.value.schemaId === "minecraft.vec3.v1"
    ) {
      const raw = sample.value.value;
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        const { x, y, z } = raw as Record<string, unknown>;
        if (
          typeof x === "number" && Number.isFinite(x) &&
          typeof y === "number" && Number.isFinite(y) &&
          typeof z === "number" && Number.isFinite(z)
        ) {
          selfFeet = { x, y, z };
        }
      }
      continue;
    }
    if (sample.subject.kind !== "entity") continue;
    const entityId = sample.subject.entityId;
    entityIds.add(entityId);
    if (sample.property.name === "entity.name" && sample.value?.type === "string") {
      names.set(entityId, sample.value.value.toLowerCase().replace(/^minecraft:/, ""));
    } else if (sample.property.name === "entity.uuid" && sample.value?.type === "string") {
      const uuid = normalizeEntityUuid(sample.value.value);
      if (uuid !== null) uuids.set(entityId, uuid);
    } else if (
      sample.property.name === "entity.position" &&
      sample.value?.type === "json" &&
      sample.value.schemaId === "minecraft.vec3.v1"
    ) {
      const pos = blockPositionOf(sample.value.value);
      if (pos !== null) positions.set(entityId, pos);
    }
  }

  const byUuid = new Map<string, ObservedEntityWithUuid>();
  for (const [entityId, uuid] of uuids) {
    const name = names.get(entityId);
    if (name === undefined) continue;
    const position = positions.get(entityId) ?? null;
    const prev = byUuid.get(uuid);
    if (prev === undefined || (prev.position === null && position !== null)) {
      byUuid.set(uuid, { entityId, uuid, name, position });
    }
  }
  return {
    entities: [...byUuid.values()],
    totalObservedEntities: entityIds.size,
    selfFeet,
  };
}

function* factPages<T>(readPage: (after: string | undefined) => FactPage<T>) {
  let after: string | undefined;
  do {
    const page = readPage(after);
    yield* page.items;
    after = page.nextAfter;
  } while (after !== undefined);
}

function anchorSearchResult(
  anchors: MinecraftSpatialAnchorFact[],
  totalMatched: number,
  labelCounts: MinecraftSpatialAnchorCount[],
): MinecraftSpatialAnchorSearchResult {
  const result = {
    anchors: Object.freeze(anchors),
    truncated: totalMatched > anchors.length,
    diagnostics: EMPTY_DIAGNOSTICS,
    totalMatched,
    labelCounts: Object.freeze(labelCounts.map((entry) => Object.freeze(entry))),
    preFiltered: true,
  };
  // Older L5 bridges reject enumerable keys outside their frozen contract.
  for (const key of ["totalMatched", "labelCounts", "preFiltered"] as const) {
    if (!SPATIAL_ANCHOR_SEARCH_RESULT_KEYS.some((supported: string) => supported === key)) {
      Object.defineProperty(result, key, { enumerable: false });
    }
  }
  return Object.freeze(result);
}

function containerBlockName(container: ContainerAnchorFact): string | undefined {
  const name = container.hostData?.blockName;
  if (typeof name === "string" && name.length > 0) return name;
  if (container.externalRef.includes("@")) return container.externalRef.split("@")[0] || undefined;
  return undefined;
}

const BED_OFFSETS = {
  west: { x: -1, z: 0 },
  north: { x: 0, z: -1 },
  south: { x: 0, z: 1 },
  east: { x: 1, z: 0 },
} as const;

function bedFacing(value: unknown): keyof typeof BED_OFFSETS | undefined {
  if (value === "north" || value === "south" || value === "east" || value === "west") return value;
  return undefined;
}

function bedPart(value: unknown): "foot" | "head" | undefined {
  return value === "foot" || value === "head" ? value : undefined;
}

function collapseBedPlaces(places: Iterable<PlaceFact>, sessionId: string) {
  const projected = Array.from(places, (place) => ({
    place,
    observedAt: place.observedAt,
    stale: place.source.sessionId !== sessionId,
    placedByAgent: place.hostData?.placedByAgent === true,
  }));
  const beds = projected.flatMap((anchor) => {
    const { place } = anchor;
    if (place.location.kind !== "exact" || !place.label.endsWith("_bed")) return [];
    return [{
      anchor,
      pos: place.location.pos,
      part: bedPart(place.hostData?.bedPart),
      facing: bedFacing(place.hostData?.bedFacing),
    }];
  }).sort((left, right) =>
    left.pos.x - right.pos.x || left.pos.y - right.pos.y || left.pos.z - right.pos.z
  );
  const byCell = new Map(beds.map((bed) => [coordinateKey(bed.pos), bed]));
  const paired = new Set<string>();
  const hidden = new Set<string>();

  function merge(left: (typeof beds)[number], right: (typeof beds)[number]): void {
    const leftRank = left.part === "foot" ? 2 : Number(left.anchor.placedByAgent);
    const rightRank = right.part === "foot" ? 2 : Number(right.anchor.placedByAgent);
    const lower = left.pos.x - right.pos.x || left.pos.y - right.pos.y || left.pos.z - right.pos.z;
    const [canonical, partner] = leftRank > rightRank || (leftRank === rightRank && lower < 0)
      ? [left.anchor, right.anchor]
      : [right.anchor, left.anchor];
    canonical.placedByAgent ||= partner.placedByAgent;
    canonical.observedAt = Math.max(canonical.observedAt, partner.observedAt);
    canonical.stale &&= partner.stale;
    paired.add(canonical.place.id);
    paired.add(partner.place.id);
    hidden.add(partner.place.id);
  }

  for (const bed of beds) {
    if (paired.has(bed.anchor.place.id) || bed.part === undefined || bed.facing === undefined) continue;
    const { x, y, z } = bed.pos;
    const offset = BED_OFFSETS[bed.facing];
    const direction = bed.part === "foot" ? 1 : -1;
    const partner = byCell.get(coordinateKey({ x: x + direction * offset.x, y, z: z + direction * offset.z }));
    if (partner !== undefined &&
        !paired.has(partner.anchor.place.id) &&
        partner.anchor.place.label === bed.anchor.place.label &&
        partner.part !== bed.part &&
        (partner.facing === undefined || partner.facing === bed.facing)) {
      merge(bed, partner);
    }
  }
  // Resolve exact counterparts before using horizontal adjacency for name-only beds.
  for (const bed of beds) {
    if (paired.has(bed.anchor.place.id) || bed.facing !== undefined) continue;
    const { x, y, z } = bed.pos;
    const partner = Object.values(BED_OFFSETS)
      .map((offset) => byCell.get(coordinateKey({ x: x + offset.x, y, z: z + offset.z })))
      .find((candidate) =>
        candidate !== undefined &&
        !paired.has(candidate.anchor.place.id) &&
        candidate.facing === undefined &&
        candidate.anchor.place.label === bed.anchor.place.label
      );
    if (partner !== undefined) merge(bed, partner);
  }
  return projected.filter(({ place }) => !hidden.has(place.id));
}

function readLimits(limits: SpatialReadLimits): SpatialReadLimits {
  return {
    maxElements: clampi(limits.maxElements, 1, SPATIAL_FACTS_LIMITS.maxElementsPerRead),
    maxPartitions: clampi(limits.maxPartitions, 1, SPATIAL_FACTS_LIMITS.maxPartitionsPerRead),
    maxSnapshotBytes: clampi(limits.maxSnapshotBytes, 1, SPATIAL_FACTS_LIMITS.maxSnapshotBytes),
    maxResultBytes: clampi(limits.maxResultBytes, 1, SPATIAL_FACTS_LIMITS.maxResultBytes),
    timeoutMs: clampi(limits.timeoutMs, 1, SPATIAL_FACTS_LIMITS.maxTimeoutMs),
  };
}

function capabilitiesFor(): SpatialSpaceDescription["capabilities"] {
  const common = {
    contractVersion: CONTRACT_VERSION,
    supportsSnapshotConsistency: true,
    supportsVersionValidation: true,
    maxElements: SPATIAL_FACTS_LIMITS.maxElementsPerRead,
    maxPartitions: SPATIAL_FACTS_LIMITS.maxPartitionsPerRead,
    maxSnapshotBytes: SPATIAL_FACTS_LIMITS.maxSnapshotBytes,
    precision:
      "integer block grid; block names are exact, state properties may be incomplete",
  };
  return Object.freeze([
    Object.freeze({
      operationId: "spatial.read.voxel-window/v1",
      ...common,
      representations: Object.freeze([SPATIAL_REPRESENTATION]),
      fields: Object.freeze(["occupancy", "material"] as const),
    }),
    Object.freeze({
      operationId: "spatial.read.topology-neighborhood/v1",
      ...common,
      representations: Object.freeze([SPATIAL_REPRESENTATION]),
      fields: Object.freeze(["occupancy"] as const),
    }),
    Object.freeze({
      operationId: "spatial.read.partition-summaries/v1",
      ...common,
      representations: Object.freeze([SPATIAL_REPRESENTATION]),
      fields: Object.freeze(["occupancy", "material"] as const),
    }),
    Object.freeze({
      operationId: "spatial.changes.partition-events/v1",
      ...common,
      representations: Object.freeze([SPATIAL_REPRESENTATION]),
      fields: Object.freeze(["occupancy"] as const),
    }),
  ]);
}

export const DEFAULT_SPATIAL_SNAPSHOT_LIMITS: Required<SnapshotLimits> = Object.freeze({
  maxVoxelSections: 320_000,
  maxObservedCells: 32_000_000,
  maxPaletteEntries: 6_400_000,
  maxBytes: 2 * 1024 * 1024 * 1024,
  maxFacts: 500_000,
  maxFactBytes: 128 * 1024 * 1024,
});

/**
 * Default resident voxel working-set limits. Decoded high-observation sections
 * around a base/mine occupy ~1 MB each; sizing `maxResidentBytes` at 512 MiB
 * keeps multi-chunk bases, vertical shafts, and portal corridors resident
 * instead of failing `byte_capacity` at ~31 sections under the 32 MiB backend
 * default. Explicit caller overrides in `config.residency` still take priority.
 */
export const DEFAULT_SPATIAL_RESIDENCY_LIMITS: Required<ResidencyLimits> = Object.freeze({
  maxResidentSections: 1_000,
  maxResidentBytes: 512 * 1024 * 1024,
  maxLoadBatchSections: 256,
  maxPins: 1_024,
  maxPinnedSections: 10_000,
});

function resolveSpatialResidencyLimits(
  overrides: ResidencyLimits | undefined
): Required<ResidencyLimits> {
  return {
    maxResidentSections:
      overrides?.maxResidentSections ?? DEFAULT_SPATIAL_RESIDENCY_LIMITS.maxResidentSections,
    maxResidentBytes:
      overrides?.maxResidentBytes ?? DEFAULT_SPATIAL_RESIDENCY_LIMITS.maxResidentBytes,
    maxLoadBatchSections:
      overrides?.maxLoadBatchSections ?? DEFAULT_SPATIAL_RESIDENCY_LIMITS.maxLoadBatchSections,
    maxPins: overrides?.maxPins ?? DEFAULT_SPATIAL_RESIDENCY_LIMITS.maxPins,
    maxPinnedSections:
      overrides?.maxPinnedSections ?? DEFAULT_SPATIAL_RESIDENCY_LIMITS.maxPinnedSections,
  };
}

const DEFAULT_SPATIAL_VOXEL_BATCH_MAX_BYTES = 8 * 1024 * 1024;

function resolveSpatialSnapshotLimits(
  overrides: SnapshotLimits | undefined
): Required<SnapshotLimits> {
  return {
    maxVoxelSections:
      overrides?.maxVoxelSections ?? DEFAULT_SPATIAL_SNAPSHOT_LIMITS.maxVoxelSections,
    maxObservedCells:
      overrides?.maxObservedCells ?? DEFAULT_SPATIAL_SNAPSHOT_LIMITS.maxObservedCells,
    maxPaletteEntries:
      overrides?.maxPaletteEntries ?? DEFAULT_SPATIAL_SNAPSHOT_LIMITS.maxPaletteEntries,
    maxBytes: overrides?.maxBytes ?? DEFAULT_SPATIAL_SNAPSHOT_LIMITS.maxBytes,
    maxFacts: overrides?.maxFacts ?? DEFAULT_SPATIAL_SNAPSHOT_LIMITS.maxFacts,
    maxFactBytes: overrides?.maxFactBytes ?? DEFAULT_SPATIAL_SNAPSHOT_LIMITS.maxFactBytes,
  };
}

export interface CreateMinecraftSpatialMemoryOptions extends MinecraftSpatialMemoryConfig {
  readonly readFootprints?: () => readonly MinecraftFootprintFact[];
  readonly snapshotLimits?: SnapshotLimits;
}

/**
 * Creates one spatial memory owner. No database is opened and no directory is
 * created until `initialize()` is called explicitly.
 */
const CORRIDOR_PRUNE_INTERVAL_MS = 30 * 60 * 1_000;
const MAX_ONLINE_ACTIVITY_GAP_MS = 5 * 60 * 1_000;

export function createMinecraftSpatialMemory(
  config: CreateMinecraftSpatialMemoryOptions
): MinecraftSpatialMemory {
  const resolved: ResolvedSpatialConfig = resolveSpatialConfig(config);
  const configuredSessionId = config.sessionId;

  let lifecycle: Lifecycle = "idle";
  let session: SpatialSession | null = null;
  let manager: WorkingSetManager | null = null;
  const ownerToken = randomUUID();
  let currentEpoch = config.sourceEpoch;
  let currentEnvironmentRevision = resolved.environmentRevision;
  let currentDimension: string | undefined = undefined;
  let sessionGeneration = 0;
  let sessionId = sessionIdFor(currentEpoch);
  let sequence = 0;
  let lastCheckpointId: string | null = null;
  let inFlightCheckpoint: Promise<SpatialCheckpointResult> | null = null;
  let unsubscribeMap: (() => void) | null = null;
  let pendingIngestions = 0;
  let ingestChain: Promise<unknown> = Promise.resolve();
  let persistenceChain: Promise<unknown> = Promise.resolve();
  let initializeAttempt: Promise<void> | null = null;
  let closeAttempt: Promise<CloseResult> | null = null;
  let lastOnlineActivityAt: number | null = null;
  let lastObservedOnlineState: string | null = null;
  let onlineActiveMs = 0;
  let offlinePausedMs = 0;
  let nextCorridorPruneOnlineMs = CORRIDOR_PRUNE_INTERVAL_MS;

  const subscriptions = new Map<symbol, SubscriptionEntry>();
  const changeQueue: ChangeReport[] = [];
  let deliveryScheduled = false;
  let changeBatchesDelivered = 0;
  let changeBatchesDropped = 0;
  let changeDeliveryErrors = 0;
  let ingestionRejections = 0;
  let deliveredSequence = 0;

  /**
   * The resolved config with the revision currently bound to this owner. A
   * reconnect or dimension change can advance the environment revision while
   * the world, generation and provider stay fixed.
   */
  function currentConfig(): ResolvedSpatialConfig {
    if (currentEnvironmentRevision === resolved.environmentRevision) {
      return resolved;
    }
    return Object.freeze({
      ...resolved,
      environmentRevision: currentEnvironmentRevision,
    });
  }

  function runtime(): SpatialReadRuntime {
    if (lifecycle !== "open" || session === null) {
      throw new DomainProviderError(
        "provider_unavailable",
        "spatial memory is not initialized"
      );
    }
    const activeSession = session;
    const activeManager = manager;
    return {
      map: activeSession.voxel,
      manager: activeManager,
      ...(activeManager === null
        ? {}
        : {
            prepareBatch: async (batch, signal) => {
              const runPrepare = () =>
                serializePersistence(async () => {
                  if (
                    lifecycle !== "open" ||
                    session !== activeSession ||
                    manager !== activeManager
                  ) {
                    throw new DomainProviderError(
                      "provider_unavailable",
                      "spatial memory is not initialized"
                    );
                  }
                  return activeManager.prepare(batch);
                }, signal);

              const prepared = await runPrepare();
              const retryableCapacity =
                prepared.status === "failed" &&
                prepared.capacity !== null &&
                (prepared.capacity.kind === "no_eligible_candidates" ||
                  prepared.capacity.kind === "byte_capacity" ||
                  prepared.capacity.kind === "count_capacity" ||
                  prepared.capacity.kind === "unload_budget_exhausted");
              if (!retryableCapacity) {
                return prepared;
              }
              if (prepared.lease.token.length > 0) {
                releasePinTokensSafely(activeSession, [prepared.lease.token]);
              }
              signal?.throwIfAborted();
              if (activeSession.voxel.hasPendingChanges()) {
                await safeCheckpointForEviction();
              }
              signal?.throwIfAborted();
              if (
                lifecycle !== "open" ||
                session !== activeSession ||
                manager !== activeManager
              ) {
                throw new DomainProviderError(
                  "provider_unavailable",
                  "spatial memory is not initialized"
                );
              }
              const limits = activeSession.residencyLimits;
              await freeWithResidentPins(
                activeSession,
                activeManager,
                batch,
                Math.floor(limits.maxResidentBytes * PRESSURE_TARGET_RATIO),
                Math.floor(limits.maxResidentSections * PRESSURE_TARGET_RATIO)
              );
              signal?.throwIfAborted();
              return runPrepare();
            },
          }),
      releasePins: (tokens) => {
        session?.releasePins(tokens);
      },
      maxPrepareBatchSections: activeSession.residencyLimits.maxLoadBatchSections,
      config: currentConfig(),
      sourceEpoch: currentEpoch,
      sessionId,
      staleRestoredEvidence: resolved.staleRestoredEvidence,
    };
  }

  function scopeFor(spaceId: string): SpatialScope {
    return createSpatialScope(currentConfig(), spaceId, currentEpoch, sessionId);
  }

  function sessionIdFor(epoch: number): string {
    const base =
      configuredSessionId ??
      defaultSessionId(resolved.world.generation, epoch);
    // The owner token makes restored evidence from a previous process
    // distinguishable even when composition reuses the same session prefix and
    // epoch. Without it, persisted observations would look like this session's.
    return `${base}:epoch-${epoch}:${ownerToken}:session-${sessionGeneration}`;
  }

  function assertContextMatches(
    scope: SpatialScope,
    context: SpatialFactsContext
  ): SpatialSession {
    if (lifecycle !== "open" || session === null) {
      throw new DomainProviderError(
        "provider_unavailable",
        "spatial memory is not initialized"
      );
    }
    if (!scopeMatches(scope, resolved, currentEpoch)) {
      throw new DomainProviderError(
        "permission_denied",
        "spatial scope does not match the trusted world binding"
      );
    }
    assertSpatialBinding(
      scope,
      createSpatialWorldBinding(currentConfig(), currentEpoch, sessionId)
    );
    if (spatialScopeKey(scope) !== spatialScopeKey(context.spatialScope)) {
      throw new DomainProviderError(
        "permission_denied",
        "spatial call context does not match the query scope"
      );
    }
    return session;
  }

  function clearSubscriptions(): void {
    subscriptions.clear();
  }

  function bindSourceEpoch(sourceEpoch: number): void {
    if (!Number.isSafeInteger(sourceEpoch) || sourceEpoch < 0) {
      throw new MinecraftSpatialError(
        "scope_mismatch",
        "source epoch must be a non-negative safe integer"
      );
    }
    if (sourceEpoch < currentEpoch) {
      throw new MinecraftSpatialError(
        "scope_mismatch",
        `source epoch cannot move backwards (${sourceEpoch} < ${currentEpoch})`
      );
    }
    if (sourceEpoch === currentEpoch) return;
    currentEpoch = sourceEpoch;
    sessionId = sessionIdFor(sourceEpoch);
    // A new incarnation invalidates subscriptions bound to the old scope.
    clearSubscriptions();
    if (lifecycle === "open" && session !== null) {
      session.voxel.beginSession(sessionId);
    }
  }

  function bindSourceContext(
    sourceEpoch: number,
    environmentRevision: string,
    dimension: string
  ): void {
    if (!Number.isSafeInteger(sourceEpoch) || sourceEpoch < 0) {
      throw new MinecraftSpatialError(
        "scope_mismatch",
        "source epoch must be a non-negative safe integer"
      );
    }
    if (sourceEpoch < currentEpoch) {
      throw new MinecraftSpatialError(
        "scope_mismatch",
        `source epoch cannot move backwards (${sourceEpoch} < ${currentEpoch})`
      );
    }
    if (
      typeof environmentRevision !== "string" ||
      environmentRevision.length === 0
    ) {
      throw new MinecraftSpatialError(
        "scope_mismatch",
        "environment revision must be a non-empty string"
      );
    }
    if (
      typeof dimension !== "string" ||
      dimension.length === 0 ||
      dimension === "unknown"
    ) {
      throw new MinecraftSpatialError(
        "scope_mismatch",
        "dimension must be a known non-empty string"
      );
    }
    const moved = sourceEpoch !== currentEpoch;
    if (
      !moved &&
      environmentRevision === currentEnvironmentRevision &&
      dimension === currentDimension
    ) {
      return;
    }
    const contextChanged =
      environmentRevision !== currentEnvironmentRevision ||
      dimension !== currentDimension;
    if (moved || contextChanged) {
      currentEpoch = sourceEpoch;
      if (contextChanged) sessionGeneration += 1;
      sessionId = sessionIdFor(sourceEpoch);
      clearSubscriptions();
    }
    currentEnvironmentRevision = environmentRevision;
    currentDimension = dimension;
    if ((moved || contextChanged) && lifecycle === "open" && session !== null) {
      session.voxel.beginSession(sessionId);
    }
  }

  function rejectReport(
    code: MinecraftSpatialIngestRejectionCode,
    detail: string
  ): MinecraftSpatialIngestReport {
    ingestionRejections += 1;
    return emptyReport(code, detail);
  }

  function advanceEpochIfNewer(epoch: unknown): void {
    if (Number.isSafeInteger(epoch) && (epoch as number) > currentEpoch) {
      bindSourceEpoch(epoch as number);
    }
  }

  function mappingContext(): SpatialMappingContext {
    return {
      backendWorldId: resolved.backendWorldId,
      adapterWorldIdentity: resolved.world.adapterWorldIdentity,
      adapterOwnerId: resolved.adapterOwnerId,
      generation: resolved.world.generation,
      sourceEpoch: currentEpoch,
      sessionId,
      nextSequence: () => {
        sequence += 1;
        return sequence;
      },
    };
  }

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (pendingIngestions >= MAX_PENDING_INGESTIONS) {
      return Promise.reject(
        new MinecraftSpatialError(
          "backend_unavailable",
          "too many spatial ingestions are already pending"
        )
      );
    }
    pendingIngestions += 1;
    const next = ingestChain.then(operation, operation);
    ingestChain = next.then(
      () => undefined,
      () => undefined
    );
    return next.finally(() => {
      pendingIngestions -= 1;
    });
  }

  /**
   * Serializes backend persistence and working-set operations against
   * SpatialSession's single-flight lock while remaining abort-responsive
   * while queued. Once `operation()` begins, it always settles back to its
   * caller so acquired pin leases are never orphaned on mid-flight abort.
   */
  async function serializePersistence<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    const previous = persistenceChain;
    let release!: () => void;
    persistenceChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    try {
      if (signal === undefined) {
        await previous;
      } else {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () =>
            reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
          previous.then(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          });
        });
        if (signal.aborted) {
          throw signal.reason ?? new DOMException("Aborted", "AbortError");
        }
      }
      started = true;
      return await operation();
    } finally {
      if (started) {
        release();
      } else {
        void previous.then(() => release());
      }
    }
  }

  const PRESSURE_HIGH_WATER_RATIO = 0.8;
  const PRESSURE_TARGET_RATIO = 0.6;
  const BYTES_PER_OBSERVATION_ESTIMATE = 1_200;
  const WORKING_SET_BUSY_RETRIES = 2;
  const WORKING_SET_BUSY_DELAY_MS = 5;

  function isResidencyCapacityError(error: unknown): boolean {
    const text = String(error);
    return (
      text.includes("maxResidentBytes") ||
      text.includes("maxResidentSections")
    );
  }

  function isWorkingSetBusyError(error: unknown): boolean {
    if (error instanceof Error) {
      if ((error as { readonly code?: unknown }).code === "busy") return true;
      if (error.message.toLowerCase().includes("busy")) return true;
    }
    return false;
  }

  function releasePinTokensSafely(
    active: SpatialSession,
    tokens: readonly string[]
  ): void {
    if (tokens.length === 0) return;
    try {
      active.releasePins(tokens);
    } catch {
      // Best-effort pin cleanup; a closed session already dropped its leases.
    }
  }

  function observationSectionKeys(
    active: SpatialSession,
    observations: readonly Observation[]
  ): SectionKey[] {
    const keys = new Map<string, SectionKey>();
    for (const observation of observations) {
      const { cx, cz, sy } = blockToSection(
        observation.pos.x,
        observation.pos.y,
        observation.pos.z
      );
      const id = `${observation.dim}|${cx},${cz},${sy}`;
      if (!keys.has(id)) {
        keys.set(id, {
          worldId: active.voxel.worldId,
          dim: observation.dim,
          cx,
          cz,
          sy,
        });
      }
    }
    return [...keys.values()];
  }

  async function safeCheckpointForEviction(): Promise<boolean> {
    if (
      lifecycle !== "open" ||
      session === null ||
      !session.voxel.hasPendingChanges()
    ) {
      return false;
    }
    try {
      await checkpoint();
      return true;
    } catch {
      return false;
    }
  }

  async function freeWithResidentPins(
    active: SpatialSession,
    activeManager: WorkingSetManager,
    incomingKeys: readonly SectionKey[],
    targetBytes: number,
    targetSections: number
  ): Promise<void> {
    for (let attempt = 0; attempt <= WORKING_SET_BUSY_RETRIES; attempt += 1) {
      if (lifecycle !== "open" || session !== active || manager !== activeManager) {
        return;
      }
      try {
        await serializePersistence(async () => {
          if (lifecycle !== "open" || session !== active || manager !== activeManager) {
            return;
          }
          const protectedKeys = incomingKeys.filter(
            (key) => active.voxel.sectionResidency(key).residency === "resident"
          );
          let leaseToken = "";
          try {
            if (protectedKeys.length > 0) {
              leaseToken = active.pinSections(protectedKeys).token;
            }
            activeManager.free({
              bytes: targetBytes,
              sections: targetSections,
            });
          } finally {
            if (leaseToken.length > 0) {
              releasePinTokensSafely(active, [leaseToken]);
            }
          }
        });
        return;
      } catch (error) {
        if (isWorkingSetBusyError(error) && attempt < WORKING_SET_BUSY_RETRIES) {
          await new Promise((resolve) =>
            setTimeout(resolve, WORKING_SET_BUSY_DELAY_MS)
          );
          continue;
        }
        // Unrecoverable or persistent busy gate: let the caller's write path
        // report any remaining backend rejection accurately.
        return;
      }
    }
  }

  async function relieveResidencyPressure(
    active: SpatialSession,
    observations: readonly Observation[],
    force: boolean
  ): Promise<void> {
    const activeManager = manager;
    if (
      activeManager === null ||
      lifecycle !== "open" ||
      session !== active
    ) {
      return;
    }
    const limits = active.residencyLimits;
    const size = active.voxel.residentSize();
    const incomingKeys = observationSectionKeys(active, observations);
    const incomingNewSections = incomingKeys.filter(
      (key) => active.voxel.sectionResidency(key).residency !== "resident"
    ).length;
    const estimatedBytes = observations.length * BYTES_PER_OBSERVATION_ESTIMATE;
    const needsBytes =
      force ||
      size.bytes + estimatedBytes >
        limits.maxResidentBytes * PRESSURE_HIGH_WATER_RATIO;
    const needsSections =
      force ||
      size.sections + incomingNewSections >
        limits.maxResidentSections * PRESSURE_HIGH_WATER_RATIO;
    if (!needsBytes && !needsSections) {
      return;
    }
    const targetBytes = Math.max(
      0,
      Math.min(
        Math.floor(limits.maxResidentBytes * PRESSURE_TARGET_RATIO),
        limits.maxResidentBytes - estimatedBytes
      )
    );
    const targetSections = Math.max(
      0,
      Math.min(
        Math.floor(limits.maxResidentSections * PRESSURE_TARGET_RATIO),
        limits.maxResidentSections - incomingNewSections
      )
    );
    await freeWithResidentPins(
      active,
      activeManager,
      incomingKeys,
      targetBytes,
      targetSections
    );
    if (lifecycle !== "open" || session !== active || manager !== activeManager) {
      return;
    }
    const afterCleanFree = active.voxel.residentSize();
    if (
      (afterCleanFree.bytes > targetBytes ||
        afterCleanFree.sections > targetSections) &&
      active.voxel.hasPendingChanges()
    ) {
      const checkpointed = await safeCheckpointForEviction();
      if (
        checkpointed &&
        lifecycle === "open" &&
        session === active &&
        manager === activeManager
      ) {
        await freeWithResidentPins(
          active,
          activeManager,
          incomingKeys,
          targetBytes,
          targetSections
        );
      }
    }
  }

  async function observeBatchWithEviction(
    active: SpatialSession,
    observations: readonly Observation[],
    gaps: readonly ObservationGap[]
  ): Promise<ChangeReport> {
    await relieveResidencyPressure(active, observations, false);
    if (lifecycle !== "open" || session !== active) {
      throw new Error("spatial memory closed before observation write");
    }
    try {
      return active.voxel.observeBatch({
        observations: [...observations],
        unobserved: [...gaps],
      });
    } catch (error) {
      if (!isResidencyCapacityError(error)) {
        throw error;
      }
      await relieveResidencyPressure(active, observations, true);
      if (lifecycle !== "open" || session !== active) {
        throw new Error("spatial memory closed before observation retry");
      }
      return active.voxel.observeBatch({
        observations: [...observations],
        unobserved: [...gaps],
      });
    }
  }

  async function prepareBatchWithRetry(
    active: SpatialSession,
    activeManager: WorkingSetManager,
    batch: readonly SectionKey[]
  ) {
    for (let attempt = 0; attempt <= WORKING_SET_BUSY_RETRIES; attempt += 1) {
      if (lifecycle !== "open" || session !== active || manager !== activeManager) {
        return null;
      }
      try {
        return await serializePersistence(async () => {
          if (lifecycle !== "open" || session !== active || manager !== activeManager) {
            return null;
          }
          return activeManager.prepare(batch);
        });
      } catch (error) {
        if (isWorkingSetBusyError(error) && attempt < WORKING_SET_BUSY_RETRIES) {
          await new Promise((resolve) =>
            setTimeout(resolve, WORKING_SET_BUSY_DELAY_MS)
          );
          continue;
        }
        throw error;
      }
    }
    return null;
  }

  async function ensureResident(observations: readonly Observation[]): Promise<{
    readonly blocked: readonly Observation[];
    readonly detail: string | null;
    readonly release: () => void;
  }> {
    const active = session;
    if (lifecycle !== "open" || active === null) {
      return {
        blocked: [...observations],
        detail: "session is not open",
        release: () => undefined,
      };
    }
    const keys = new Map<string, SectionKey>();
    for (const observation of observations) {
      const { cx, cz, sy } = blockToSection(
        observation.pos.x,
        observation.pos.y,
        observation.pos.z
      );
      const key: SectionKey = {
        worldId: active.voxel.worldId,
        dim: observation.dim,
        cx,
        cz,
        sy,
      };
      const info = active.voxel.sectionResidency(key);
      if (info.residency === "not_resident") {
        keys.set(`${observation.dim}|${cx},${cz},${sy}`, key);
      }
    }
    const leaseTokens: string[] = [];
    const releaseAll = (): void => {
      if (leaseTokens.length === 0) return;
      const toRelease = leaseTokens.splice(0, leaseTokens.length);
      releasePinTokensSafely(active, toRelease);
    };
    const failedKeys = new Set<string>();
    if (keys.size > 0) {
      const batchSize = active.residencyLimits.maxLoadBatchSections;
      const all = [...keys.values()];
      const activeManager = manager;
      try {
        for (let index = 0; index < all.length; index += batchSize) {
          if (lifecycle !== "open" || session !== active) {
            releaseAll();
            return {
              blocked: [...observations],
              detail: "spatial memory closed during section preparation",
              release: () => undefined,
            };
          }
          const batch = all.slice(index, index + batchSize);
          try {
            if (activeManager !== null) {
              let prepared = await prepareBatchWithRetry(
                active,
                activeManager,
                batch
              );
              if (prepared === null || lifecycle !== "open" || session !== active) {
                if (prepared !== null && prepared.lease.token.length > 0) {
                  releasePinTokensSafely(active, [prepared.lease.token]);
                }
                releaseAll();
                return {
                  blocked: [...observations],
                  detail: "spatial memory closed during section preparation",
                  release: () => undefined,
                };
              }
              if (prepared.lease.token.length > 0) {
                leaseTokens.push(prepared.lease.token);
              }
              const retryableCapacity =
                prepared.status === "failed" &&
                prepared.capacity !== null &&
                (prepared.capacity.kind === "no_eligible_candidates" ||
                  prepared.capacity.kind === "byte_capacity" ||
                  prepared.capacity.kind === "count_capacity" ||
                  prepared.capacity.kind === "unload_budget_exhausted");
              if (retryableCapacity && active.voxel.hasPendingChanges()) {
                const checkpointed = await safeCheckpointForEviction();
                if (lifecycle !== "open" || session !== active) {
                  releaseAll();
                  return {
                    blocked: [...observations],
                    detail: "spatial memory closed during section preparation",
                    release: () => undefined,
                  };
                }
                if (checkpointed) {
                  prepared = await prepareBatchWithRetry(
                    active,
                    activeManager,
                    batch
                  );
                  if (prepared === null || lifecycle !== "open" || session !== active) {
                    if (prepared !== null && prepared.lease.token.length > 0) {
                      releasePinTokensSafely(active, [prepared.lease.token]);
                    }
                    releaseAll();
                    return {
                      blocked: [...observations],
                      detail: "spatial memory closed during section preparation",
                      release: () => undefined,
                    };
                  }
                  if (prepared.lease.token.length > 0) {
                    leaseTokens.push(prepared.lease.token);
                  }
                }
              }
              if (prepared.status === "failed") {
                for (const key of batch) {
                  if (active.voxel.sectionResidency(key).residency !== "resident") {
                    failedKeys.add(`${key.dim}|${key.cx},${key.cz},${key.sy}`);
                  }
                }
              }
            } else {
              await serializePersistence(async () => {
                if (lifecycle !== "open" || session !== active) return;
                await active.loadSections(batch);
              });
              if (lifecycle !== "open" || session !== active) {
                releaseAll();
                return {
                  blocked: [...observations],
                  detail: "spatial memory closed during section preparation",
                  release: () => undefined,
                };
              }
            }
          } catch {
            if (lifecycle !== "open" || session !== active) {
              releaseAll();
              return {
                blocked: [...observations],
                detail: "spatial memory closed during section preparation",
                release: () => undefined,
              };
            }
            for (const key of batch) {
              if (active.voxel.sectionResidency(key).residency !== "resident") {
                failedKeys.add(`${key.dim}|${key.cx},${key.cz},${key.sy}`);
              }
            }
          }
        }
      } catch (error) {
        releaseAll();
        return {
          blocked: [...observations],
          detail: `failed to prepare observation sections: ${String(error)}`,
          release: () => undefined,
        };
      }
    }
    if (lifecycle !== "open" || session !== active) {
      releaseAll();
      return {
        blocked: [...observations],
        detail: "spatial memory closed during section preparation",
        release: () => undefined,
      };
    }
    const blocked: Observation[] = [];
    for (const observation of observations) {
      const { cx, cz, sy } = blockToSection(
        observation.pos.x,
        observation.pos.y,
        observation.pos.z
      );
      const key: SectionKey = {
        worldId: active.voxel.worldId,
        dim: observation.dim,
        cx,
        cz,
        sy,
      };
      const residency = active.voxel.sectionResidency(key).residency;
      if (
        failedKeys.has(`${key.dim}|${key.cx},${key.cz},${key.sy}`) ||
        residency === "not_resident" ||
        residency === "loading" ||
        residency === "load_failed"
      ) {
        blocked.push(observation);
      }
    }
    return {
      blocked,
      detail: blocked.length === 0 ? null : "observation sections are not resident",
      release: releaseAll,
    };
  }

  function summarizeChangeReport(change: ChangeReport | null): {
    readonly changedSections: number;
    readonly changedCells: number;
    readonly insertedCells: number;
  } {
    let changedSections = 0;
    let changedCells = 0;
    let insertedCells = 0;
    for (const section of change?.sections ?? []) {
      if (section.invalidated) changedSections += 1;
      for (const cell of section.cells) {
        if (cell.kind !== "refreshed") changedCells += 1;
        if (cell.kind === "inserted") insertedCells += 1;
      }
    }
    return { changedSections, changedCells, insertedCells };
  }

  function ingestReport(
    attempted: number,
    rejections: RejectionCollector,
    change: ChangeReport | null,
    superseded: number,
    gaps: number,
    accepted: number
  ): MinecraftSpatialIngestReport {
    const { changedSections, changedCells, insertedCells } = summarizeChangeReport(change);
    const rejectionList = rejections.list();
    const rejected = rejections.total;
    ingestionRejections += rejected;
    return Object.freeze({
      accepted,
      superseded,
      attempted,
      rejected,
      rejections: rejectionList,
      changedSections,
      changedCells,
      insertedCells,
      gaps,
      ok: rejected === 0,
    });
  }

  function countSuperseded(observations: readonly Observation[]): number {
    if (session === null) return 0;
    let superseded = 0;
    for (const observation of observations) {
      const view = session.voxel.cellAt(
        observation.dim,
        observation.pos.x,
        observation.pos.y,
        observation.pos.z
      );
      if (!view.observed) continue;
      if (view.evidence.observation.observedAt > observation.observedAt) {
        superseded += 1;
      }
    }
    return superseded;
  }

  const trackedPlaceCells = new Map<string, PlaceFact>();
  const resourcePatches = new ResourcePatchIndex(resolved.backendWorldId);
  const trackedContainerCells = new Map<string, ContainerAnchorFact>();
  const MAX_PLACED_BLOCKS = 65_536;
  const placedBlocks = new Map<string, string>();
  const placedBlocksPath =
    resolved.databasePath === ":memory:"
      ? null
      : join(dirname(resolved.databasePath), "placed-blocks.json");
  let placedBlocksDirty = false;

  function loadPlacedBlocks(): void {
    placedBlocks.clear();
    placedBlocksDirty = false;
    if (placedBlocksPath === null) return;
    try {
      const parsed: unknown = JSON.parse(readFileSync(placedBlocksPath, "utf8"));
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        (parsed as { readonly worldId?: unknown }).worldId !== resolved.backendWorldId
      ) {
        return;
      }
      const entries = (parsed as { readonly blocks?: unknown }).blocks;
      if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
        return;
      }
      for (const [key, value] of Object.entries(entries)) {
        if (typeof value === "string" && value.length > 0 && placedBlocks.size < MAX_PLACED_BLOCKS) {
          placedBlocks.set(key, value);
        }
      }
    } catch {
      // Missing or unreadable sidecar starts empty without breaking spatial open.
    }
  }

  function serializePlacedBlocks(): string {
    return JSON.stringify({
      version: 1,
      worldId: resolved.backendWorldId,
      blocks: Object.fromEntries(placedBlocks),
    });
  }

  async function persistPlacedBlocks(): Promise<void> {
    if (placedBlocksPath === null || !placedBlocksDirty) return;
    // Checkpoints share the persistence chain. A mutation during I/O dirties the next snapshot.
    const tmpPath = `${placedBlocksPath}.${ownerToken}.tmp`;
    placedBlocksDirty = false;
    try {
      await writeFile(tmpPath, serializePlacedBlocks(), "utf8");
      for (let attempt = 1; ; attempt++) {
        try {
          await rename(tmpPath, placedBlocksPath);
          return;
        } catch (error) {
          const retryable = error instanceof Error && "code" in error &&
            (error.code === "EPERM" || error.code === "EBUSY" || error.code === "EACCES");
          if (!retryable || attempt === 3) throw error;
        }
        await delay(10 * attempt);
      }
    } catch {
      placedBlocksDirty = true;
      await rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  const recentQueriedResources = createRecentQueriedResourceStore(
    MAX_RECENT_QUERIED_RESOURCES
  );
  const recentQueriedResourcesPath =
    resolved.databasePath === ":memory:"
      ? null
      : join(dirname(resolved.databasePath), "recent-queried-resources.json");
  let recentQueriedResourcesDirty = false;

  function loadRecentQueriedResources(): void {
    recentQueriedResources.clear();
    recentQueriedResourcesDirty = false;
    if (recentQueriedResourcesPath === null) return;
    try {
      recentQueriedResources.load(
        readFileSync(recentQueriedResourcesPath, "utf8"),
        resolved.backendWorldId
      );
    } catch {
      // Missing or unreadable sidecar starts empty without breaking spatial open.
    }
  }

  function serializeRecentQueriedResources(): string {
    return recentQueriedResources.serialize(resolved.backendWorldId);
  }

  async function persistRecentQueriedResources(): Promise<void> {
    if (recentQueriedResourcesPath === null || !recentQueriedResourcesDirty) return;
    const tmpPath = `${recentQueriedResourcesPath}.${ownerToken}.tmp`;
    recentQueriedResourcesDirty = false;
    try {
      await writeFile(tmpPath, serializeRecentQueriedResources(), "utf8");
      for (let attempt = 1; ; attempt++) {
        try {
          await rename(tmpPath, recentQueriedResourcesPath);
          return;
        } catch (error) {
          const retryable = error instanceof Error && "code" in error &&
            (error.code === "EPERM" || error.code === "EBUSY" || error.code === "EACCES");
          if (!retryable || attempt === 3) throw error;
        }
        await delay(10 * attempt);
      }
    } catch {
      recentQueriedResourcesDirty = true;
      await rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  const partitionSummaries = createPartitionSummaryIndex();
  const partitionSummariesPath =
    resolved.databasePath === ":memory:"
      ? null
      : join(dirname(resolved.databasePath), "partition-summaries.json");
  let partitionSummariesDirty = false;

  function loadPartitionSummaries(): void {
    partitionSummaries.clear();
    partitionSummariesDirty = false;
    if (partitionSummariesPath === null) return;
    try {
      partitionSummaries.load(
        readFileSync(partitionSummariesPath, "utf8"),
        resolved.backendWorldId
      );
    } catch {
      // Missing or unreadable sidecar triggers lazy backfill without breaking spatial open.
    }
  }

  function syncDirtyPartitionSummaries(active: SpatialSession, includeAllResident = false): void {
    const keys = partitionSummaries.drainDirtyKeys();
    for (const key of keys) {
      const section = active.voxel.sectionAt(key.dim, key.cx * 16, key.sy * 16, key.cz * 16);
      if (section !== null && partitionSummaries.updateFromSection(section)) {
        partitionSummariesDirty = true;
      }
    }
    if (includeAllResident) {
      for (const key of active.voxel.residentSectionKeys()) {
        const section = active.voxel.sectionAt(key.dim, key.cx * 16, key.sy * 16, key.cz * 16);
        if (section !== null && partitionSummaries.updateFromSection(section)) {
          partitionSummariesDirty = true;
        }
      }
    }
  }

  async function persistPartitionSummaries(): Promise<void> {
    if (partitionSummariesPath === null || !partitionSummariesDirty) return;
    const tmpPath = `${partitionSummariesPath}.${ownerToken}.tmp`;
    partitionSummariesDirty = false;
    try {
      await writeFile(tmpPath, partitionSummaries.serialize(resolved.backendWorldId), "utf8");
      for (let attempt = 1; ; attempt++) {
        try {
          await rename(tmpPath, partitionSummariesPath);
          return;
        } catch (error) {
          const retryable = error instanceof Error && "code" in error &&
            (error.code === "EPERM" || error.code === "EBUSY" || error.code === "EACCES");
          if (!retryable || attempt === 3) throw error;
        }
        await delay(10 * attempt);
      }
    } catch {
      partitionSummariesDirty = true;
      await rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  function recordPlacedBlock(dim: string, pos: MinecraftBlockPosition, rawName: string): void {
    const key = `${dim}:${coordinateKey(pos)}`;
    const normalized = rawName.replace(/^minecraft:/, "").toLowerCase();
    if (placedBlocks.get(key) === normalized) return;
    if (!placedBlocks.has(key) && placedBlocks.size >= MAX_PLACED_BLOCKS) {
      const oldest = placedBlocks.keys().next().value;
      if (oldest !== undefined) placedBlocks.delete(oldest);
    }
    placedBlocks.set(key, normalized);
    placedBlocksDirty = true;
  }

  function clearPlacedBlock(dim: string, pos: MinecraftBlockPosition): void {
    const key = `${dim}:${coordinateKey(pos)}`;
    if (placedBlocks.delete(key)) {
      placedBlocksDirty = true;
    }
  }

  function isWaypointPlace(place: PlaceFact): boolean {
    return place.id.startsWith("waypoint:") || place.hostData?.kind === "waypoint";
  }

  function isEndCrystalPlace(place: PlaceFact): boolean {
    return place.hostData?.kind === "end_crystal" || place.label === "end_crystal";
  }

  function isTrackedMobPlace(place: PlaceFact): boolean {
    return place.hostData?.kind === "tracked_mob" || place.id.startsWith("mob:");
  }

  const missedMobChecks = new Map<string, { count: number; lastAt: number }>();

  /**
   * Conservative voxel sightline check between the player's eye and a
   * remembered mob's body center. Returns false when any intermediate cell
   * along the segment is an observed non-transparent solid block (wall,
   * floor, ceiling, terrain ridge), preventing false removals across walls
   * or between surface and underground levels.
   */
  function hasUnobstructedVoxelSightline(
    active: SpatialSession,
    dim: string,
    feet: { readonly x: number; readonly y: number; readonly z: number },
    target: MinecraftBlockPosition
  ): boolean {
    const startX = feet.x;
    const startY = feet.y + 1.62;
    const startZ = feet.z;
    const endX = target.x + 0.5;
    const endY = target.y + 0.9;
    const endZ = target.z + 0.5;
    const dx = endX - startX;
    const dy = endY - startY;
    const dz = endZ - startZ;
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 0.75) return true;
    const steps = Math.ceil(dist * 2);
    const eyeCellKey = `${Math.floor(startX)},${Math.floor(startY)},${Math.floor(startZ)}`;
    const targetCellKey = `${target.x},${target.y},${target.z}`;
    let lastCheckedKey = eyeCellKey;
    for (let step = 1; step < steps; step += 1) {
      const t = step / steps;
      const cx = Math.floor(startX + dx * t);
      const cy = Math.floor(startY + dy * t);
      const cz = Math.floor(startZ + dz * t);
      const key = `${cx},${cy},${cz}`;
      if (key === lastCheckedKey || key === eyeCellKey || key === targetCellKey) continue;
      lastCheckedKey = key;
      const view = active.voxel.cellAt(dim, cx, cy, cz);
      if (view.observed && !isSightlineTransparentBlock(view.evidence.observation.state.name)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Synchronizes UUID-identified friendly animals, villagers, and iron golems
   * with spatial memory on every online snapshot:
   * - inserts newly observed tracked mobs with `observedAt` (no TTL expiry);
   * - updates coordinates in place when a tracked mob moves (or resurrects it
   *   if previously marked gone);
   * - cleans up cross-dimension duplicates and species-transformation ghosts
   *   (e.g. villager -> zombie_villager) immediately;
   * - marks tracked mobs as gone after 2 consecutive distinct-timestamp
   *   untruncated, unobstructed near-range snapshots confirm absence;
   * - compacts excess gone history to prevent SQLite bloat.
   *
   * Ingestion itself must never fail because tracked-mob indexing did.
   */
  async function syncObservedTrackedMobs(
    snapshot: MinecraftObservationSnapshot
  ): Promise<void> {
    if (snapshot.onlineState !== "online" || !isKnownDimension(snapshot.dimension)) {
      return;
    }
    const active = session;
    if (active === null) return;
    try {
      const { entities, totalObservedEntities, selfFeet } = observedEntitiesWithUuid(snapshot);
      const allMobPlaces = [
        ...factPages((after) => active.facts.places({ after, includeGone: true })),
      ].filter(isTrackedMobPlace);

      if (entities.length === 0 && allMobPlaces.every((place) => place.gone)) {
        return;
      }

      const byId = new Map<string, PlaceFact>();
      const activeByUuid = new Map<string, PlaceFact[]>();
      const activeInDim: PlaceFact[] = [];
      let goneTrackedCount = 0;

      for (const place of allMobPlaces) {
        byId.set(place.id, place);
        if (place.gone) {
          goneTrackedCount += 1;
          continue;
        }
        if (place.dim === snapshot.dimension) {
          activeInDim.push(place);
        }
        const placeUuid = normalizeEntityUuid(place.hostData?.uuid);
        if (placeUuid !== null) {
          const list = activeByUuid.get(placeUuid);
          if (list === undefined) activeByUuid.set(placeUuid, [place]);
          else list.push(place);
        }
      }

      const provenance = { source: "vision", sessionId };
      const observedTrackedUuids = new Set<string>();
      const markedGoneIds = new Set<string>();
      let changed = false;

      // Step 1: upsert newly observed / moved tracked mobs, and clean up
      // cross-dimension duplicates or entities that transformed out of whitelist.
      for (const entity of entities) {
        const activeRecordsForUuid = activeByUuid.get(entity.uuid) ?? [];
        if (!isTrackedMobSpecies(entity.name)) {
          for (const staleRecord of activeRecordsForUuid) {
            const goneAt = Math.max(snapshot.capturedAt, staleRecord.observedAt + 1);
            const marked = active.facts.markPlaceGone(staleRecord.id, {
              observedAt: goneAt,
              source: provenance,
            });
            if (marked.outcome === "updated") {
              changed = true;
              goneTrackedCount += 1;
            }
            markedGoneIds.add(staleRecord.id);
            missedMobChecks.delete(staleRecord.id);
          }
          continue;
        }

        observedTrackedUuids.add(entity.uuid);
        const id = `mob:${snapshot.dimension}:${entity.uuid}`;
        missedMobChecks.delete(id);

        // Clean up any stale record for this UUID in another dimension (e.g. portal transfer).
        for (const otherRecord of activeRecordsForUuid) {
          if (otherRecord.id === id) continue;
          const goneAt = Math.max(snapshot.capturedAt, otherRecord.observedAt + 1);
          const marked = active.facts.markPlaceGone(otherRecord.id, {
            observedAt: goneAt,
            source: provenance,
          });
          if (marked.outcome === "updated") {
            changed = true;
            goneTrackedCount += 1;
          }
          markedGoneIds.add(otherRecord.id);
          missedMobChecks.delete(otherRecord.id);
        }

        if (entity.position === null) continue;
        const previous = byId.get(id);
        const prevTime = previous === undefined
          ? -1
          : Math.max(previous.observedAt, previous.goneAt ?? -1);
        const isNew = previous === undefined;
        const isResurrect = previous?.gone === true;
        const moved =
          previous !== undefined &&
          (previous.location.kind !== "exact" ||
            previous.location.pos.x !== entity.position.x ||
            previous.location.pos.y !== entity.position.y ||
            previous.location.pos.z !== entity.position.z);
        const speciesChanged = previous !== undefined && previous.label !== entity.name;
        const heartbeatDue =
          previous !== undefined &&
          !previous.gone &&
          snapshot.capturedAt - previous.observedAt >= TRACKED_MOB_HEARTBEAT_MS;

        if (!isNew && !isResurrect && !moved && !speciesChanged && !heartbeatDue) {
          continue;
        }
        if (heartbeatDue && !isResurrect && !moved && !speciesChanged && snapshot.capturedAt <= prevTime) {
          continue;
        }

        const writeAt =
          previous !== undefined && snapshot.capturedAt <= prevTime
            ? prevTime + 1
            : snapshot.capturedAt;
        const hostData = {
          kind: "tracked_mob",
          uuid: entity.uuid,
          entityId: entity.entityId,
          sessionId,
          note: TRACKED_MOB_NOTE,
        };
        const upserted = active.facts.upsertPlace({
          id,
          kind: "place",
          label: entity.name,
          worldId: resolved.backendWorldId,
          dim: snapshot.dimension,
          location: { kind: "exact", pos: { ...entity.position } },
          observedAt: writeAt,
          source: provenance,
          gone: false,
          hostData,
        });
        if (upserted.outcome === "inserted" || upserted.outcome === "updated") {
          changed = true;
          if (isResurrect && goneTrackedCount > 0) goneTrackedCount -= 1;
        }
      }

      // Step 2: visibility-verified disappearance removal when snapshot is
      // complete (includes entities domain, untruncated, below maxEntities cap, >= 8m radius).
      const canVerifyAbsence =
        selfFeet !== null &&
        snapshot.scope.domains.includes("entities") &&
        snapshot.scope.radius >= 8 &&
        !snapshot.scope.truncated &&
        totalObservedEntities < snapshot.scope.maxEntities;

      if (canVerifyAbsence && activeInDim.length > 0) {
        const verifyRadius = Math.min(snapshot.scope.radius - 2, TRACKED_MOB_MAX_VERIFY_RADIUS);
        for (const place of activeInDim) {
          if (place.location.kind !== "exact" || markedGoneIds.has(place.id)) continue;
          const placeUuid = normalizeEntityUuid(place.hostData?.uuid);
          if (placeUuid !== null && observedTrackedUuids.has(placeUuid)) continue;
          const { x, y, z } = place.location.pos;
          const hDist = Math.hypot(x + 0.5 - selfFeet.x, z + 0.5 - selfFeet.z);
          const dy = Math.abs(y - selfFeet.y);
          if (hDist > verifyRadius || dy > TRACKED_MOB_MAX_VERIFY_DY) {
            missedMobChecks.delete(place.id);
            continue;
          }
          if (!hasUnobstructedVoxelSightline(active, snapshot.dimension, selfFeet, place.location.pos)) {
            missedMobChecks.delete(place.id);
            continue;
          }
          const prevMiss = missedMobChecks.get(place.id);
          if (prevMiss !== undefined && snapshot.capturedAt <= prevMiss.lastAt) {
            continue;
          }
          const nextCount = (prevMiss?.count ?? 0) + 1;
          if (nextCount >= TRACKED_MOB_MISS_THRESHOLD) {
            const goneAt = Math.max(snapshot.capturedAt, place.observedAt + 1);
            const marked = active.facts.markPlaceGone(place.id, {
              observedAt: goneAt,
              source: provenance,
            });
            if (marked.outcome === "updated") {
              changed = true;
              goneTrackedCount += 1;
            }
            missedMobChecks.delete(place.id);
          } else {
            missedMobChecks.set(place.id, { count: nextCount, lastAt: snapshot.capturedAt });
          }
        }
      }

      if (changed) {
        if (goneTrackedCount > TRACKED_MOB_MAX_GONE_RETENTION) {
          active.facts.compactGone({ keepGonePlaces: TRACKED_MOB_MAX_GONE_RETENTION });
        }
        await persistFactChanges(active);
      }
    } catch {
      // Spatial-entity indexing must never break voxel ingestion.
    }
  }

  async function persistFactChanges(active: SpatialSession): Promise<boolean> {
    try {
      await checkpoint();
      if (
        lifecycle === "open" &&
        session === active &&
        active.facts.hasPendingChanges()
      ) {
        await checkpoint();
      }
      return !active.facts.hasPendingChanges();
    } catch {
      return false;
    }
  }

  /**
   * Persists observed `end_crystal` entities as place anchors, refreshing the
   * cage note when the surrounding barrier changes. Ingestion itself must not
   * fail because semantic entity indexing did.
   */
  async function recordObservedEndCrystals(
    snapshot: MinecraftObservationSnapshot
  ): Promise<void> {
    if (snapshot.onlineState !== "online" || !isKnownDimension(snapshot.dimension)) {
      return;
    }
    const active = session;
    if (active === null) return;
    const crystals = observedEndCrystals(snapshot);
    if (crystals.length === 0) return;
    try {
      const existing = new Map<string, PlaceFact>();
      for (const place of factPages((after) =>
        active.facts.places({ dim: snapshot.dimension, after })
      )) {
        existing.set(place.id, place);
      }
      const provenance = { source: "vision", sessionId };
      let changed = false;
      for (const crystal of crystals) {
        const { x, y, z } = crystal.position;
        const id = `end_crystal:${snapshot.dimension}:${x},${y},${z}`;
        const note = crystal.barrier === null
          ? undefined
          : `behind=${crystal.barrier.label}@(${crystal.barrier.position.x},${crystal.barrier.position.y},${crystal.barrier.position.z})`;
        const hostData = {
          kind: "end_crystal",
          ...(note === undefined ? {} : { note }),
        };
        const previous = existing.get(id);
        const previousNote =
          typeof previous?.hostData?.note === "string"
            ? previous.hostData.note
            : undefined;
        const result = active.facts.upsertPlace({
          id,
          kind: "place",
          label: "end_crystal",
          worldId: resolved.backendWorldId,
          dim: snapshot.dimension,
          location: { kind: "exact", pos: { ...crystal.position } },
          observedAt: snapshot.capturedAt,
          source: provenance,
          gone: false,
          hostData,
        });
        if (result.outcome === "inserted" || result.outcome === "updated") {
          changed = true;
        }
        if (previousNote !== note) {
          const updated = active.facts.updateHostData("place", id, hostData);
          if (updated.outcome === "updated") changed = true;
        }
      }
      if (changed) await persistFactChanges(active);
    } catch {
      // Spatial-entity indexing must never break voxel ingestion.
    }
  }

  function waypointPlaceId(dim: string, name: string): string {
    const normalized = name.trim().toLowerCase().replace(/\s+/g, "_");
    return `waypoint:${dim}:${normalized}`;
  }

  function seedTrackedAnchors(active: SpatialSession): void {
    trackedPlaceCells.clear();
    trackedContainerCells.clear();
    missedMobChecks.clear();
    for (const place of factPages((after) => active.facts.places({ after }))) {
      if (
        place.location.kind === "exact" &&
        !isWaypointPlace(place) &&
        !isTrackedMobPlace(place)
      ) {
        trackedPlaceCells.set(`${place.dim}:${coordinateKey(place.location.pos)}`, place);
      }
    }
    resourcePatches.seed(active.facts);
    // A gone legacy container still reserves its externalRef in the store.
    for (const container of factPages((after) => active.facts.containers({ after, includeGone: true }))) {
      trackedContainerCells.set(`${container.dim}:${coordinateKey(container.pos)}`, container);
    }
  }

  function writeContainerAnchor(
    active: SpatialSession,
    incoming: ContainerAnchorFact,
    blockName: string,
    selfPlaced: boolean
  ) {
    const cellKey = `${incoming.dim}:${coordinateKey(incoming.pos)}`;
    const existing = trackedContainerCells.get(cellKey);
    const placedByAgent = selfPlaced || (
      existing !== undefined &&
      !existing.gone &&
      containerBlockName(existing) === blockName &&
      existing.hostData?.placedByAgent === true
    );
    const hostData = { blockName, ...(placedByAgent ? { placedByAgent: true } : {}) };
    const { id, externalRef } = existing ?? incoming;
    let { record, outcome } = active.facts.upsertContainer({ ...incoming, id, externalRef, hostData });
    if (
      outcome === "conflict" &&
      record.id === id &&
      record.externalRef === externalRef &&
      !record.gone &&
      record.observedAt === incoming.observedAt &&
      containerBlockName(record) === blockName
    ) {
      // Vision, action and window observations can describe the same shell at
      // one timestamp. Retain its fact identity and persist any added metadata.
      const updated = active.facts.updateHostData("container", id, hostData);
      record = { ...record, hostData: updated.record.hostData };
      outcome = updated.outcome;
    }
    trackedContainerCells.set(cellKey, record);
    return { record, outcome };
  }

  function readPlaceAnchors(active: SpatialSession, dim: string) {
    return collapseBedPlaces(factPages((after) => active.facts.places({ dim, after })), sessionId);
  }

  const OPEN_WATER_ABOVE_ALLOWLIST: ReadonlySet<string> = new Set([
    "air", "cave_air", "void_air", "lily_pad",
  ]);

  function isOpenWaterSurfaceVoxel(
    active: SpatialSession,
    dim: string,
    x: number,
    y: number,
    z: number
  ): Observation | null {
    const cell = active.voxel.cellAt(dim, x, y, z);
    if (!cell.observed) return null;
    const obs = cell.evidence.observation;
    if (obs.source !== "vision" && obs.source !== "agent_action") return null;
    if (obs.state.name.replace(/^minecraft:/, "") !== "water") return null;
    const above = active.voxel.cellAt(dim, x, y + 1, z);
    if (above.observed) {
      const aboveName = above.evidence.observation.state.name.replace(/^minecraft:/, "");
      if (!OPEN_WATER_ABOVE_ALLOWLIST.has(aboveName)) return null;
    }
    return obs;
  }

  function collectOpenWaterNeighborhood(
    active: SpatialSession,
    dim: string,
    pos: MinecraftBlockPosition
  ): readonly Observation[] | null {
    const center = isOpenWaterSurfaceVoxel(active, dim, pos.x, pos.y, pos.z);
    if (center === null) return null;
    const members: Observation[] = [];
    let minX = pos.x;
    let maxX = pos.x;
    let minZ = pos.z;
    let maxZ = pos.z;
    for (let dx = -2; dx <= 2; dx += 1) {
      for (let dz = -2; dz <= 2; dz += 1) {
        const member = dx === 0 && dz === 0
          ? center
          : isOpenWaterSurfaceVoxel(active, dim, pos.x + dx, pos.y, pos.z + dz);
        if (member === null) continue;
        members.push(member);
        if (member.pos.x < minX) minX = member.pos.x;
        if (member.pos.x > maxX) maxX = member.pos.x;
        if (member.pos.z < minZ) minZ = member.pos.z;
        if (member.pos.z > maxZ) maxZ = member.pos.z;
      }
    }
    return members.length >= 9 && maxX - minX >= 2 && maxZ - minZ >= 2 ? members : null;
  }

  function syncSemanticAnchors(
    active: SpatialSession,
    observations: readonly Observation[],
    sensorContacts?: ReadonlySet<Observation>
  ): void {
    const resourceBatch: ResourceCellSyncInput[] = [];
    const resourceBatchKeys = new Set<string>();
    const shrunkWaterChecks: Array<{
      readonly dim: string;
      readonly pos: MinecraftBlockPosition;
      readonly observedAt: number;
      readonly source: { readonly source: Observation["source"]; readonly sessionId: string };
    }> = [];
    for (const obs of observations) {
      const rawName = obs.state.name.replace(/^minecraft:/, "");
      const cellKey = `${obs.dim}:${coordinateKey(obs.pos)}`;
      const source = sensorContacts?.has(obs) ? "local_rescan" : obs.source;
      const provenance = { source, sessionId: obs.sessionId };
      // Strict zero-x-ray boundary: only DDA-verified vision observations and
      // direct agent actions may create or refresh semantic anchors. Navigation
      // cube samples (`local_rescan`) read behind solid walls for collision
      // planning and must NEVER index unseen ores, places, or containers;
      // they may only revoke already-tracked anchors when a cell changes.
      const mayIndexAnchor =
        source === "vision" || source === "agent_action";
      const isStation = STATION_BLOCKS.has(rawName);
      const isPlaceFixture = isPlaceFixtureBlock(rawName);
      const isResource = isResourceAnchorBlock(rawName, obs.dim);
      const isContainer = isContainerAnchorBlock(rawName);
      const indexesPlace = isStation || isPlaceFixture;
      const existingPlace = trackedPlaceCells.get(cellKey);
      const trackedResLabel = resourcePatches.trackedLabel(cellKey);
      const tracksResource = trackedResLabel !== undefined;
      const isWaterSurfaceCandidate =
        rawName === "water" && obs.dim !== "the_nether" && mayIndexAnchor;
      const coversTrackedWater =
        !OPEN_WATER_ABOVE_ALLOWLIST.has(rawName) &&
        resourcePatches.trackedLabel(
          `${obs.dim}:${obs.pos.x},${obs.pos.y - 1},${obs.pos.z}`
        ) === "open_water";
      const existingContainer = trackedContainerCells.get(cellKey);
      const recordedPlaced = placedBlocks.get(cellKey);
      const placedChanged =
        recordedPlaced !== undefined && recordedPlaced !== rawName.toLowerCase();
      if (existingPlace === undefined && !tracksResource && !placedChanged &&
          !isWaterSurfaceCandidate && !coversTrackedWater &&
          (existingContainer === undefined || existingContainer.gone) &&
          !(mayIndexAnchor && (indexesPlace || isResource || isContainer))) continue;

      // Batch submission can succeed even when a cell retains newer evidence.
      const cell = active.voxel.cellAt(obs.dim, obs.pos.x, obs.pos.y, obs.pos.z);
      if (!cell.observed ||
          cell.evidence.observation.observedAt !== obs.observedAt ||
          cell.evidence.observation.state.name !== obs.state.name) continue;

      if (placedChanged) {
        placedBlocks.delete(cellKey);
        placedBlocksDirty = true;
      }

      if (coversTrackedWater) {
        shrunkWaterChecks.push({
          dim: obs.dim,
          pos: { x: obs.pos.x, y: obs.pos.y - 1, z: obs.pos.z },
          observedAt: obs.observedAt,
          source: provenance,
        });
      }

      if (isWaterSurfaceCandidate) {
        const openWaterMembers = collectOpenWaterNeighborhood(active, obs.dim, obs.pos);
        if (openWaterMembers !== null) {
          if (!resourceBatchKeys.has(cellKey)) {
            resourceBatchKeys.add(cellKey);
            resourceBatch.push({
              dim: obs.dim, pos: obs.pos, rawName: "open_water", isResource: true, mayIndexAnchor: true,
              observedAt: obs.observedAt, source: provenance,
            });
          }
          for (const member of openWaterMembers) {
            const memberKey = `${member.dim}:${coordinateKey(member.pos)}`;
            if (resourceBatchKeys.has(memberKey) || resourcePatches.trackedLabel(memberKey) === "open_water") {
              continue;
            }
            resourceBatchKeys.add(memberKey);
            resourceBatch.push({
              dim: member.dim, pos: member.pos, rawName: "open_water", isResource: true, mayIndexAnchor: true,
              observedAt: member.observedAt,
              source: { source: member.source, sessionId: member.sessionId },
            });
          }
        } else if (trackedResLabel === "open_water") {
          resourceBatchKeys.add(cellKey);
          resourceBatch.push({
            dim: obs.dim, pos: obs.pos, rawName, isResource: false, mayIndexAnchor,
            observedAt: obs.observedAt, source: provenance,
          });
          shrunkWaterChecks.push({ dim: obs.dim, pos: obs.pos, observedAt: obs.observedAt, source: provenance });
        }
      } else if (tracksResource || (isResource && mayIndexAnchor)) {
        resourceBatchKeys.add(cellKey);
        resourceBatch.push({
          dim: obs.dim, pos: obs.pos, rawName, isResource, mayIndexAnchor,
          observedAt: obs.observedAt, source: provenance,
        });
        if (trackedResLabel === "open_water") {
          shrunkWaterChecks.push({ dim: obs.dim, pos: obs.pos, observedAt: obs.observedAt, source: provenance });
        }
      }

      const placeId = isPlaceFixture ? `place:${cellKey}` : `station:${cellKey}`;
      try {
        if (existingPlace !== undefined &&
            (!indexesPlace || existingPlace.id !== placeId || (!mayIndexAnchor && existingPlace.label !== rawName))) {
          const { record } = active.facts.markPlaceGone(existingPlace.id, {
            observedAt: obs.observedAt,
            source: provenance,
          });
          if (record.gone) trackedPlaceCells.delete(cellKey);
        }
        if (indexesPlace && mayIndexAnchor &&
            (existingPlace === undefined || obs.observedAt >= existingPlace.observedAt)) {
          const previousData = existingPlace?.label === rawName ? existingPlace.hostData : undefined;
          const placedByAgent = obs.source === "agent_action" || previousData?.placedByAgent === true;
          const part = rawName.endsWith("_bed")
            ? bedPart(obs.state.properties.part) ?? bedPart(previousData?.bedPart)
            : undefined;
          const facing = rawName.endsWith("_bed")
            ? bedFacing(obs.state.properties.facing) ?? bedFacing(previousData?.bedFacing)
            : undefined;
          const hostData = {
            ...(placedByAgent ? { placedByAgent: true } : {}),
            ...(part === undefined ? {} : { bedPart: part }),
            ...(facing === undefined ? {} : { bedFacing: facing }),
          };
          let { record } = active.facts.upsertPlace({
            id: placeId,
            kind: isPlaceFixture ? "place"
              : rawName === "nether_portal" || rawName === "end_portal" || rawName === "end_gateway"
                ? "portal"
                : "station",
            label: rawName,
            worldId: resolved.backendWorldId,
            dim: obs.dim,
            location: { kind: "exact", pos: { ...obs.pos } },
            observedAt: obs.observedAt,
            source: provenance,
            gone: false,
            hostData,
          });
          if (!record.gone && record.label === rawName && record.observedAt === obs.observedAt) {
            if (record.hostData?.placedByAgent !== hostData.placedByAgent ||
                record.hostData?.bedPart !== part || record.hostData?.bedFacing !== facing) {
              active.facts.updateHostData("place", placeId, hostData);
              record = { ...record, hostData };
            }
            trackedPlaceCells.set(cellKey, record);
          }
        }
      } catch {
        // Semantic indexing must never break voxel ingestion.
      }

      if (isContainer && mayIndexAnchor) {
        try {
          writeContainerAnchor(active, {
            id: `container:${cellKey}`,
            worldId: resolved.backendWorldId,
            dim: obs.dim,
            pos: { ...obs.pos },
            externalRef: cellKey,
            observedAt: obs.observedAt,
            source: provenance,
            gone: false,
          }, rawName, obs.source === "agent_action");
        } catch {
          // Semantic indexing must never break voxel ingestion.
        }
      } else if (existingContainer !== undefined && !existingContainer.gone &&
          (!isContainer || containerBlockName(existingContainer) !== rawName)) {
        try {
          const { record } = active.facts.markContainerGone(existingContainer.id, {
            observedAt: obs.observedAt,
            source: provenance,
          });
          trackedContainerCells.set(cellKey, record);
        } catch {
          // Ignore already-gone or mismatched records.
        }
      }
    }
    if (shrunkWaterChecks.length > 0) {
      const checkedNeighborKeys = new Set<string>();
      for (const check of shrunkWaterChecks) {
        for (let dx = -2; dx <= 2; dx += 1) {
          for (let dz = -2; dz <= 2; dz += 1) {
            const nx = check.pos.x + dx;
            const ny = check.pos.y;
            const nz = check.pos.z + dz;
            const neighborKey = `${check.dim}:${nx},${ny},${nz}`;
            if (checkedNeighborKeys.has(neighborKey) || resourceBatchKeys.has(neighborKey)) continue;
            checkedNeighborKeys.add(neighborKey);
            if (resourcePatches.trackedLabel(neighborKey) !== "open_water") continue;
            if (collectOpenWaterNeighborhood(active, check.dim, { x: nx, y: ny, z: nz }) !== null) continue;
            resourceBatchKeys.add(neighborKey);
            resourceBatch.push({
              dim: check.dim,
              pos: { x: nx, y: ny, z: nz },
              rawName: "water",
              isResource: false,
              mayIndexAnchor: false,
              observedAt: check.observedAt,
              source: check.source,
            });
          }
        }
      }
    }
    try {
      resourcePatches.syncBatch(active.facts, resourceBatch);
    } catch {
      // Semantic indexing must never break voxel ingestion.
    }
  }

  function preserveVisibleSource(
    active: SpatialSession,
    observations: readonly Observation[]
  ): readonly Observation[] {
    return observations.map((obs) => {
      const needsSourceCheck = obs.source === "local_rescan";
      const needsStateCheck = !obs.stateComplete;
      if (!needsSourceCheck && !needsStateCheck) return obs;
      const existing = active.voxel.cellAt(obs.dim, obs.pos.x, obs.pos.y, obs.pos.z);
      if (!existing.observed) return obs;
      const prev = existing.evidence.observation;
      if (prev.state.name !== obs.state.name) return obs;

      let next = obs;
      if (
        needsSourceCheck &&
        (prev.source === "vision" || prev.source === "agent_action")
      ) {
        // A later `local_rescan` carries `evidence: "seen"` (not `confirmed_effect`),
        // so preserve visible material provenance as `"vision"` — never `"agent_action"`,
        // which `validateObservation` rejects unless paired with `confirmed_effect` + `actionId`.
        next = { ...next, source: "vision" };
      }
      if (
        needsStateCheck &&
        prev.stateComplete &&
        prev.sessionId === obs.sessionId
      ) {
        // A name-only cursor hit or property-less readback for the same block
        // must not downgrade a current-session complete block state into
        // `stateComplete: false` (which poisons distant cells as INCOMPLETE).
        next = {
          ...next,
          state: {
            name: prev.state.name,
            properties: { ...prev.state.properties },
          },
          stateComplete: true,
        };
      }
      return next;
    });
  }

  async function applyObservations(
    observations: readonly Observation[],
    gaps: readonly ObservationGap[],
    rejections: RejectionCollector,
    sensorContacts?: ReadonlySet<Observation>
  ): Promise<{ change: ChangeReport | null; accepted: number }> {
    const active = session;
    if (active === null) return { change: null, accepted: 0 };
    const prepared = await ensureResident(observations);
    try {
      if (prepared.blocked.length > 0) {
        const blocked = new Set(prepared.blocked);
        rejections.add(
          "residency_unavailable",
          prepared.detail ?? "section unavailable",
          prepared.blocked.length
        );
        const accepted = observations.filter((observation) => !blocked.has(observation));
        if (accepted.length === 0) return { change: null, accepted: 0 };
        try {
          const result = await observeBatchWithEviction(active, preserveVisibleSource(active, accepted), gaps);
          syncSemanticAnchors(active, accepted, sensorContacts);
          return { change: result, accepted: accepted.length };
        } catch (error) {
          rejections.add("backend_rejected", String(error));
          return { change: null, accepted: 0 };
        }
      }
      const preserved = preserveVisibleSource(active, observations);
      try {
        const result = await observeBatchWithEviction(active, preserved, gaps);
        syncSemanticAnchors(active, observations, sensorContacts);
        return { change: result, accepted: preserved.length };
      } catch (error) {
        rejections.add("backend_rejected", String(error));
        return { change: null, accepted: 0 };
      }
    } finally {
      prepared.release();
    }
  }

  function trackOnlineActivityAndMaybePrune(
    snapshot: MinecraftObservationSnapshot
  ): void {
    const capturedAt = snapshot.capturedAt;
    if (!Number.isFinite(capturedAt)) return;
    if (lastOnlineActivityAt !== null && capturedAt > lastOnlineActivityAt) {
      const delta = capturedAt - lastOnlineActivityAt;
      if (
        lastObservedOnlineState === "online" &&
        snapshot.onlineState === "online" &&
        delta <= MAX_ONLINE_ACTIVITY_GAP_MS
      ) {
        onlineActiveMs += delta;
      } else {
        offlinePausedMs += delta;
      }
    }
    if (lastOnlineActivityAt === null || capturedAt >= lastOnlineActivityAt) {
      lastOnlineActivityAt = capturedAt;
      lastObservedOnlineState = snapshot.onlineState;
    }
    if (
      snapshot.onlineState === "online" &&
      session !== null &&
      onlineActiveMs >= nextCorridorPruneOnlineMs
    ) {
      nextCorridorPruneOnlineMs = onlineActiveMs + CORRIDOR_PRUNE_INTERVAL_MS;
      session.corridor.pruneExpiredSingleVisitCells({
        now: capturedAt,
        currentSessionOfflineMs: offlinePausedMs,
      });
    }
  }

  async function ingestSnapshot(
    snapshot: MinecraftObservationSnapshot
  ): Promise<MinecraftSpatialIngestReport> {
    if (lifecycle !== "open") {
      return rejectReport(
        lifecycle === "idle" ? "not_initialized" : "closed",
        lifecycle === "closing" ? "spatial memory is closing" : "spatial memory is not open"
      );
    }
    return enqueue(async () => {
      const rejections = new RejectionCollector();
      const envelope = snapshotEnvelopeProblem(
        snapshot,
        resolved.world.adapterWorldIdentity
      );
      if (envelope !== null) {
        return rejectReport(envelope.code, envelope.detail);
      }
      trackOnlineActivityAndMaybePrune(snapshot);
      advanceEpochIfNewer(snapshot.sourceEpoch);
      const mapped = mapSnapshotObservations(snapshot, mappingContext(), rejections);
      if (!mapped.ok) {
        return ingestReport(
          mapped.observations.length + mapped.gaps.length,
          rejections,
          null,
          0,
          mapped.gaps.length,
          0
        );
      }
      const superseded = countSuperseded(mapped.observations);
      // The voxel mapper treats body contact as visible material evidence.
      // Only an independent view of the same block may index that contact.
      const contactSamples = snapshot.observations.flatMap((sample) =>
        sample.origin === "local_sensor" && sample.subject.kind === "block" &&
        sample.status === "observed" &&
        (sample.key === "world.support_block" || sample.key === "world.body_cell_block")
          ? [{ cell: coordinateKey(sample.subject.position), observedAt: sample.observedAt }]
          : []
      );
      const sensorContacts = new Set(mapped.observations.filter((obs) =>
        obs.source === "vision" &&
        contactSamples.some(({ cell, observedAt }) =>
          cell === coordinateKey(obs.pos) && observedAt === obs.observedAt
        ) &&
        !snapshot.observations.some((sample) =>
          sample.origin === "current_view" && sample.subject.kind === "block" &&
          sample.status === "observed" && sample.observedAt === obs.observedAt &&
          coordinateKey(sample.subject.position) === coordinateKey(obs.pos) &&
          blockStateOfSample(sample, obs.pos)?.state.name === obs.state.name
        )
      ));
      const applied = await applyObservations(
        mapped.observations,
        mapped.gaps,
        rejections,
        sensorContacts
      );
      await recordObservedEndCrystals(snapshot);
      await syncObservedTrackedMobs(snapshot);
      return ingestReport(
        mapped.observations.length + mapped.gaps.length,
        rejections,
        applied.change,
        superseded,
        mapped.gaps.length,
        applied.accepted
      );
    });
  }

  async function ingestActionResult(
    result: MinecraftActionResult,
    options: MinecraftSpatialActionIngestOptions = {}
  ): Promise<MinecraftSpatialIngestReport> {
    if (
      options.operationId !== undefined &&
      (typeof options.operationId !== "string" ||
        options.operationId.length === 0)
    ) {
      return rejectReport("malformed", "operationId must be a non-empty string");
    }
    if (lifecycle !== "open") {
      return rejectReport(
        lifecycle === "idle" ? "not_initialized" : "closed",
        lifecycle === "closing" ? "spatial memory is closing" : "spatial memory is not open"
      );
    }
    return enqueue(async () => {
      const rejections = new RejectionCollector();
      const envelope = actionEnvelopeProblem(
        result,
        resolved.world.adapterWorldIdentity,
        resolved.world.generation,
        resolved.adapterOwnerId
      );
      if (envelope !== null) {
        return rejectReport(envelope.code, envelope.detail);
      }
      advanceEpochIfNewer(result.sourceEpoch);
      const mapped = mapActionResult(
        result,
        mappingContext(),
        rejections,
        options.operationId
      );
      if (!mapped.ok) {
        return ingestReport(
          mapped.observations.length,
          rejections,
          null,
          0,
          0,
          0
        );
      }
      const superseded = countSuperseded(mapped.observations);
      const applied = await applyObservations(mapped.observations, [], rejections);
      if (session !== null && applied.change !== null) {
        if (result.actionType === "place_cell" || result.actionType === "pillar_step") {
          for (const obs of mapped.observations) {
            const rawName = obs.state.name.replace(/^minecraft:/, "").toLowerCase();
            if (!isAirName(rawName)) {
              recordPlacedBlock(obs.dim, obs.pos, rawName);
            }
          }
        } else if (result.actionType === "mine_cell") {
          for (const obs of mapped.observations) {
            clearPlacedBlock(obs.dim, obs.pos);
          }
        }
        for (const modified of mapped.modified) {
          try {
            session.voxel.markModified(
              modified.dim,
              modified.pos,
              modified.actionId
            );
          } catch (error) {
            rejections.add("backend_rejected", `modified history rejected: ${String(error)}`);
          }
        }
      }
      return ingestReport(
        mapped.observations.length,
        rejections,
        applied.change,
        superseded,
        0,
        applied.accepted
      );
    });
  }

  const DEFAULT_VISION_WRITES = 512;
  const MAX_VISION_WRITES = 512;

  type VisionCandidate =
    | {
        readonly kind: "surface";
        readonly position: MinecraftSpatialVisionSurface["position"];
        readonly name: string;
        readonly properties: Record<string, string> | null;
        readonly observedAt: number;
        readonly order: number;
      }
    | {
        readonly kind: "air";
        readonly position: MinecraftSpatialVisionAir["position"];
        readonly properties: null;
        readonly observedAt: number;
        readonly order: number;
      };

  function visionProperties(
    value: unknown
  ): Record<string, string> | null | undefined {
    if (value === null) return null;
    const normalized = normalizeProperties(value);
    return normalized === null ? undefined : normalized;
  }

  function visionEnvelopeProblem(
    batch: MinecraftSpatialVisionBatch
  ): EnvelopeProblem | null {
    if (typeof batch !== "object" || batch === null) {
      return { code: "malformed", detail: "vision batch is required" };
    }
    if (!Array.isArray(batch.surfaces) || !Array.isArray(batch.air)) {
      return {
        code: "malformed",
        detail: "vision batch surfaces and air must be arrays",
      };
    }
    if (
      typeof batch.gaps !== "number" ||
      !Number.isSafeInteger(batch.gaps) ||
      batch.gaps < 0
    ) {
      return {
        code: "malformed",
        detail: "vision batch gaps must be a non-negative integer",
      };
    }
    if (batch.online !== true) {
      return { code: "offline", detail: "vision batch was captured while not online" };
    }
    if (batch.worldIdentity !== resolved.world.adapterWorldIdentity) {
      return {
        code: "world_mismatch",
        detail: "vision batch belongs to another adapter world",
      };
    }
    if (batch.worldGeneration !== resolved.world.generation) {
      return {
        code: "generation_mismatch",
        detail: "vision batch belongs to another world generation",
      };
    }
    if (
      resolved.adapterOwnerId !== undefined &&
      batch.ownerId !== resolved.adapterOwnerId
    ) {
      return {
        code: "world_mismatch",
        detail: "vision batch belongs to another adapter owner instance",
      };
    }
    if (batch.sourceEpoch !== currentEpoch) {
      return {
        code: "stale_epoch",
        detail: `vision batch source epoch ${String(batch.sourceEpoch)} is not the active epoch ${currentEpoch}`,
      };
    }
    if (
      currentEnvironmentRevision !== undefined &&
      batch.environmentRevision !== currentEnvironmentRevision
    ) {
      return {
        code: "stale_epoch",
        detail: "vision batch environment revision is not current",
      };
    }
    if (
      typeof batch.dimension !== "string" ||
      batch.dimension.length === 0 ||
      batch.dimension === "unknown"
    ) {
      return {
        code: "dimension_unknown",
        detail: "vision batch dimension is not known",
      };
    }
    if (currentDimension === undefined) {
      return {
        code: "dimension_unknown",
        detail: "vision batch has no bound source dimension",
      };
    }
    if (batch.dimension !== currentDimension) {
      return {
        code: "dimension_unknown",
        detail: "vision batch dimension does not match the bound dimension",
      };
    }
    return null;
  }

  function visionRejection(
    code: MinecraftSpatialIngestRejectionCode,
    detail: string
  ): MinecraftSpatialVisionIngestReport {
    ingestionRejections += 1;
    return emptyVisionReport(code, detail);
  }

  function visionReport(input: {
    readonly attempted: number;
    readonly gaps: number;
    readonly rejections: RejectionCollector;
    readonly change: ChangeReport | null;
    readonly superseded: number;
    readonly surfacesAccepted: number;
    readonly airAccepted: number;
    readonly airSkipped: number;
    readonly surfaceOverflow: number;
    readonly airOverflow: number;
  }): MinecraftSpatialVisionIngestReport {
    const { changedSections, changedCells, insertedCells } = summarizeChangeReport(input.change);
    const rejected = input.rejections.total;
    ingestionRejections += rejected;
    return Object.freeze({
      accepted: input.surfacesAccepted + input.airAccepted,
      superseded: input.superseded,
      attempted: input.attempted,
      rejected,
      rejections: input.rejections.list(),
      changedSections,
      changedCells,
      insertedCells,
      gaps: input.gaps,
      ok: rejected === 0,
      surfacesAccepted: input.surfacesAccepted,
      airAccepted: input.airAccepted,
      airSkipped: input.airSkipped,
      surfaceOverflow: input.surfaceOverflow,
      airOverflow: input.airOverflow,
    });
  }

  function residentVisionCell(
    dim: string,
    position: MinecraftSpatialVisionSurface["position"]
  ) {
    const active = session;
    if (active === null) return null;
    const { cx, cz, sy } = blockToSection(position.x, position.y, position.z);
    const residency = active.voxel.sectionResidency({
      worldId: active.voxel.worldId,
      dim,
      cx,
      cz,
      sy,
    }).residency;
    if (residency !== "resident") return null;
    return active.voxel.cellAt(dim, position.x, position.y, position.z);
  }

  function visionObservation(
    candidate: VisionCandidate,
    dim: string,
    name: string,
    stateComplete: boolean,
    sequence: number
  ): Observation {
    return {
      pos: { ...candidate.position },
      state: {
        name,
        properties:
          candidate.properties === null ? {} : { ...candidate.properties },
      },
      stateComplete,
      evidence: "seen",
      observedAt: candidate.observedAt,
      source: "vision",
      sessionId,
      sequence,
      dim,
      worldId: resolved.backendWorldId,
    };
  }

  function collectVisionCandidates(
    batch: MinecraftSpatialVisionBatch,
    rejections: RejectionCollector
  ): { readonly candidates: readonly VisionCandidate[]; readonly attempted: number } {
    const candidates = new Map<string, VisionCandidate>();
    let attempted = 0;
    let order = 0;
    const merge = (candidate: VisionCandidate): void => {
      const key = `${candidate.position.x},${candidate.position.y},${candidate.position.z}`;
      const existing = candidates.get(key);
      if (existing === undefined) {
        candidates.set(key, candidate);
        return;
      }
      const rank = (value: VisionCandidate): number =>
        value.kind === "surface" ? 2 : 1;
      const newer = candidate.observedAt > existing.observedAt;
      const sameTimeWins =
        candidate.observedAt === existing.observedAt &&
        (rank(candidate) > rank(existing) ||
          (rank(candidate) === rank(existing) &&
            candidate.order > existing.order));
      if (newer || sameTimeWins) candidates.set(key, candidate);
    };

    for (const surface of batch.surfaces) {
      attempted += 1;
      const position = integerPosition(surface?.position);
      const properties = visionProperties(surface?.properties);
      const name = typeof surface?.name === "string" ? surface.name.trim() : "";
      if (
        position === null ||
        name.length === 0 ||
        properties === undefined ||
        typeof surface.observedAt !== "number" ||
        !Number.isFinite(surface.observedAt) ||
        surface.observedAt < 0
      ) {
        rejections.add("malformed", "vision surface has no usable state");
        continue;
      }
      order += 1;
      merge({
        kind: "surface",
        position,
        name,
        properties,
        observedAt: surface.observedAt,
        order,
      });
    }
    for (const cell of batch.air) {
      attempted += 1;
      const position = integerPosition(cell?.position);
      if (
        position === null ||
        typeof cell.observedAt !== "number" ||
        !Number.isFinite(cell.observedAt) ||
        cell.observedAt < 0
      ) {
        rejections.add(
          "malformed",
          "vision air cell has no usable position/time"
        );
        continue;
      }
      order += 1;
      merge({
        kind: "air",
        position,
        properties: null,
        observedAt: cell.observedAt,
        order,
      });
    }
    return { candidates: [...candidates.values()], attempted };
  }

  function selectVisionAir(
    candidates: readonly VisionCandidate[],
    dim: string,
    maxAirUpdates: number
  ): {
    readonly observations: readonly Observation[];
    readonly skipped: number;
    readonly overflow: number;
  } {
    const observations: Observation[] = [];
    let skipped = 0;
    let overflow = 0;
    for (const candidate of candidates) {
      if (candidate.kind !== "air") continue;
      if (observations.length >= maxAirUpdates) {
        overflow += 1;
        continue;
      }
      const view = residentVisionCell(dim, candidate.position);
      if (view === null || !view.observed) {
        skipped += 1;
        continue;
      }
      if (isAirName(view.evidence.observation.state.name)) {
        skipped += 1;
        continue;
      }
      // Equal-time different content is a backend STALE conflict, not an
      // applied update. Only strictly newer air evidence may replace it.
      if (view.evidence.observation.observedAt >= candidate.observedAt) {
        skipped += 1;
        continue;
      }
      observations.push(
        visionObservation(
          candidate,
          dim,
          "air",
          true,
          mappingContext().nextSequence()
        )
      );
    }
    return { observations, skipped, overflow };
  }

  async function ingestVisionBatch(
    batch: MinecraftSpatialVisionBatch
  ): Promise<MinecraftSpatialVisionIngestReport> {
    if (lifecycle !== "open") {
      return visionRejection(
        lifecycle === "idle" ? "not_initialized" : "closed",
        lifecycle === "closing"
          ? "spatial memory is closing"
          : "spatial memory is not open"
      );
    }
    const envelope = visionEnvelopeProblem(batch);
    if (envelope !== null) {
      return visionRejection(envelope.code, envelope.detail);
    }
    const maxWrites =
      batch.maxWrites === undefined ? DEFAULT_VISION_WRITES : batch.maxWrites;
    if (
      !Number.isSafeInteger(maxWrites) ||
      maxWrites < 1 ||
      maxWrites > MAX_VISION_WRITES
    ) {
      return visionRejection(
        "malformed",
        `vision maxWrites must be an integer 1..${MAX_VISION_WRITES}`
      );
    }
    const maxAirUpdates =
      batch.maxAirUpdates === undefined
        ? Math.min(256, maxWrites)
        : batch.maxAirUpdates;
    if (
      !Number.isSafeInteger(maxAirUpdates) ||
      maxAirUpdates < 0 ||
      maxAirUpdates > maxWrites
    ) {
      return visionRejection(
        "malformed",
        `vision maxAirUpdates must be an integer 0..${maxWrites}`
      );
    }
    try {
      return await enqueue(async () => {
        if (lifecycle !== "open" || session === null) {
          return visionRejection("closed", "spatial memory is not open");
        }
        const recheck = visionEnvelopeProblem(batch);
        if (recheck !== null) {
          return visionRejection(recheck.code, recheck.detail);
        }
        const rejections = new RejectionCollector();
        const collected = collectVisionCandidates(batch, rejections);
        const air = selectVisionAir(
          collected.candidates,
          batch.dimension,
          maxAirUpdates
        );
        const remaining = maxWrites - air.observations.length;
        const surfaceCandidates = collected.candidates.filter(
          (candidate): candidate is Extract<VisionCandidate, { kind: "surface" }> =>
            candidate.kind === "surface"
        );
        const selectedSurfaces = surfaceCandidates.slice(0, remaining);
        const surfaceOverflow =
          surfaceCandidates.length - selectedSurfaces.length;
        const surfaceObservations = selectedSurfaces.map((candidate) =>
          visionObservation(
            candidate,
            batch.dimension,
            candidate.name,
            candidate.properties !== null,
            mappingContext().nextSequence()
          )
        );

        let acceptedSurfaces = surfaceObservations;
        let releasePrepared: (() => void) | null = null;
        try {
          if (surfaceObservations.length > 0) {
            const prepared = await ensureResident(surfaceObservations);
            releasePrepared = prepared.release;
            const afterLoad = visionEnvelopeProblem(batch);
            if (afterLoad !== null) {
              return visionRejection(afterLoad.code, afterLoad.detail);
            }
            if (prepared.blocked.length > 0) {
              rejections.add(
                "residency_unavailable",
                prepared.detail ?? "observation sections are not resident",
                prepared.blocked.length
              );
              const blocked = new Set(prepared.blocked);
              acceptedSurfaces = surfaceObservations.filter(
                (observation) => !blocked.has(observation)
              );
            }
          }

          const submitted = [...air.observations, ...acceptedSurfaces];
          const superseded = countSuperseded(submitted);
          let change: ChangeReport | null = null;
          if (submitted.length > 0) {
            if (session === null) {
              return visionRejection("closed", "spatial memory is not open");
            }
            try {
              const active = session;
              change = await observeBatchWithEviction(active, submitted, []);
              syncSemanticAnchors(active, submitted);
            } catch (error) {
              rejections.add("backend_rejected", String(error));
            }
          }
          return visionReport({
            attempted: collected.attempted,
            gaps: batch.gaps,
            rejections,
            change,
            superseded,
            surfacesAccepted: change === null ? 0 : acceptedSurfaces.length,
            airAccepted: change === null ? 0 : air.observations.length,
            airSkipped: air.skipped,
            surfaceOverflow,
            airOverflow: air.overflow,
          });
        } finally {
          releasePrepared?.();
        }
      });
    } catch (error) {
      if (
        error instanceof MinecraftSpatialError &&
        error.code === "backend_unavailable"
      ) {
        return visionRejection("backend_rejected", error.message);
      }
      throw error;
    }
  }

  function readCellEvidence(
    dim: string,
    position: MinecraftSpatialVisionSurface["position"]
  ): MinecraftSpatialVisionCellEvidence {
    if (lifecycle !== "open" || session === null) return { observed: false };
    const view = session.voxel.cellAt(dim, position.x, position.y, position.z);
    if (!view.observed) return { observed: false };
    const observation = view.evidence.observation;
    return {
      observed: true,
      state: {
        name: observation.state.name,
        properties: { ...observation.state.properties },
      },
      stateComplete: observation.stateComplete,
      evidence: observation.evidence,
      source: observation.source,
      freshness: view.evidence.freshness,
      sessionCurrent: observation.sessionId === sessionId,
      observedAt: observation.observedAt,
    };
  }

  const readFootprintBlocks = (dim: string): BlockReadSeam => (positions) => ({
    facts: positions.map((position) => {
      const cell = readCellEvidence(dim, position);
      return cell.observed
        ? { status: "observed", block: cell.state.name }
        : { status: "unobserved", block: null };
    }),
  });

  function ingestContainerFact(
    fact: MinecraftContainerFact
  ): MinecraftSpatialContainerIngestReport {
    if (lifecycle !== "open" || session === null) {
      return Object.freeze({
        outcome: "rejected",
        id: null,
        detail: "spatial memory is not open",
      });
    }
    const envelope = containerEnvelopeProblem(
      fact,
      resolved.world.adapterWorldIdentity,
      resolved.world.generation
    );
    if (envelope !== null) {
      return Object.freeze({
        outcome: "rejected",
        id: null,
        detail: envelope.detail,
      });
    }
    const rejections = new RejectionCollector();
    advanceEpochIfNewer(fact.sourceEpoch);
    const anchor = mapContainerFact(fact, mappingContext(), rejections);
    if (anchor === null) {
      ingestionRejections += rejections.total;
      return Object.freeze({
        outcome: "rejected",
        id: null,
        detail: rejections.list()[0]?.detail ?? "container fact rejected",
      });
    }
    try {
      const written = writeContainerAnchor(session, anchor, fact.blockName, false);
      return Object.freeze({
        outcome: written.outcome,
        id: written.record.id,
        detail:
          written.outcome === "conflict"
            ? "a different anchor already owns this container identity"
            : null,
      });
    } catch (error) {
      return Object.freeze({
        outcome: "rejected",
        id: null,
        detail: `container anchor rejected by the backend: ${String(error)}`,
      });
    }
  }

  function readContainerAnchors(options: {
    readonly dim?: string;
    readonly limit?: number;
    readonly after?: string;
  } = {}): MinecraftSpatialContainerAnchorPage {
    if (lifecycle !== "open" || session === null) {
      return Object.freeze({ items: Object.freeze([]) });
    }
    const limit = clampi(options.limit ?? 100, 1, 1_000);
    const page = session.facts.containers({
      ...(options.dim === undefined ? {} : { dim: options.dim }),
      includeGone: false,
      limit,
      ...(options.after === undefined ? {} : { after: options.after }),
    });
    return Object.freeze({
      items: Object.freeze(
        page.items.map((item) =>
          Object.freeze({
            id: item.id,
            dim: item.dim,
            pos: Object.freeze({ ...item.pos }),
            externalRef: item.externalRef,
            observedAt: item.observedAt,
            gone: item.gone,
          })
        )
      ),
      ...(page.nextAfter === undefined ? {} : { nextAfter: page.nextAfter }),
    });
  }

  function buildChangeBatches(report: ChangeReport): SpatialChangeBatch[] {
    const bySpace = new Map<string, { items: number; changes: NonNullable<SpatialChangeBatch["changes"]>[number][] }>();
    for (const section of report.sections) {
      const spaceId = section.key.dim;
      let target = bySpace.get(spaceId);
      if (target === undefined) {
        target = { items: 0, changes: [] };
        bySpace.set(spaceId, target);
      }
      if (target.items < MAX_CHANGE_BATCH_ITEMS) {
        target.changes.push({
          kind: "partition",
          id: `section:${section.key.cx},${section.key.cz},${section.key.sy}`,
          version: `r${section.revision}`,
          spaceId,
        });
        target.items += 1;
      }
      for (const cell of section.cells) {
        if (target.items >= MAX_CHANGE_BATCH_ITEMS) break;
        target.changes.push({
          kind: "element",
          id: `cell:${spaceId}:${cell.pos.x},${cell.pos.y},${cell.pos.z}`,
          spaceId,
        });
        target.items += 1;
      }
    }
    const batches: SpatialChangeBatch[] = [];
    for (const [spaceId, target] of bySpace) {
      deliveredSequence += 1;
      batches.push(
        Object.freeze({
          scope: scopeFor(spaceId),
          sourceEpoch: String(currentEpoch),
          sequence: `${currentEpoch}:${deliveredSequence}`,
          changes: Object.freeze(target.changes),
        })
      );
    }
    return batches;
  }

  function scheduleDelivery(): void {
    if (deliveryScheduled) return;
    deliveryScheduled = true;
    queueMicrotask(() => {
      deliveryScheduled = false;
      deliverChanges();
    });
  }

  function deliverChanges(): void {
    if (subscriptions.size === 0) {
      changeQueue.length = 0;
      return;
    }
    while (changeQueue.length > 0) {
      const report = changeQueue.shift()!;
      for (const batch of buildChangeBatches(report)) {
        for (const entry of subscriptions.values()) {
          if (entry.spaceId !== batch.scope.spaceId) continue;
          changeBatchesDelivered += 1;
          try {
            const returned = entry.listener(batch);
            if (returned instanceof Promise) {
              returned.catch(() => {
                changeDeliveryErrors += 1;
              });
            }
          } catch {
            changeDeliveryErrors += 1;
          }
        }
      }
    }
  }

  function onMapChange(report: ChangeReport): void {
    if (report.sections.length === 0) return;
    partitionSummaries.markDirty(report.sections.map((section) => section.key));
    changeQueue.push(report);
    while (changeQueue.length > MAX_CHANGE_QUEUE) {
      changeQueue.shift();
      changeBatchesDropped += 1;
    }
    scheduleDelivery();
  }

  function initialize(): Promise<void> {
    if (lifecycle === "open") {
      return Promise.reject(
        new MinecraftSpatialError(
          "already_initialized",
          "spatial memory is already initialized"
        )
      );
    }
    if (lifecycle === "closed" || lifecycle === "closing") {
      return Promise.reject(
        new MinecraftSpatialError(
          "closed",
          "spatial memory is closed and cannot be reopened"
        )
      );
    }
    if (lifecycle === "starting" && initializeAttempt !== null) {
      return initializeAttempt;
    }
    lifecycle = "starting";
    initializeAttempt = (async () => {
      assertSupportedRuntime();
      let opened: SpatialSession | null = null;
      try {
        const snapshotLimits = resolveSpatialSnapshotLimits(config.snapshotLimits);
        const voxelBatchMaxBytes = Math.min(
          DEFAULT_SPATIAL_VOXEL_BATCH_MAX_BYTES,
          snapshotLimits.maxBytes
        );
        const residencyLimits = resolveSpatialResidencyLimits(resolved.residency);
        opened = await openSpatialSession({
          databasePath: resolved.databasePath,
          worldId: resolved.backendWorldId,
          gameVersion: resolved.gameVersion,
          voxelLoading: "manual",
          timeoutMs: resolved.timeoutMs,
          snapshotLimits,
          voxelBatchMaxBytes,
          residencyLimits,
        });
        const workingSet = new WorkingSetManager(opened);
        opened.voxel.beginSession(sessionId);
        session = opened;
        manager = workingSet;
        seedTrackedAnchors(opened);
        loadPlacedBlocks();
        loadRecentQueriedResources();
        loadPartitionSummaries();
        unsubscribeMap = opened.voxel.subscribeChanges(onMapChange, {
          onError: () => {
            changeDeliveryErrors += 1;
          },
        });
        lifecycle = "open";
      } catch (error) {
        if (opened !== null) {
          try {
            await opened.close();
          } catch {
            // The open failure is the primary diagnostic.
          }
        }
        session = null;
        manager = null;
        if (lifecycle === "starting") lifecycle = "idle";
        throw new MinecraftSpatialError(
          "backend_unavailable",
          `failed to open the spatial backend: ${String(error)}`,
          { cause: error }
        );
      }
    })();
    return initializeAttempt;
  }

  async function checkpoint(): Promise<SpatialCheckpointResult> {
    if (lifecycle !== "open" || session === null) {
      throw new MinecraftSpatialError(
        "not_initialized",
        "spatial memory is not open"
      );
    }
    if (inFlightCheckpoint !== null) {
      return inFlightCheckpoint;
    }
    const active = session;
    const pending = serializePersistence(async () => {
      if (lifecycle !== "open" || session !== active) {
        throw new MinecraftSpatialError(
          "not_initialized",
          "spatial memory is not open"
        );
      }
      const result = await active.checkpoint();
      syncDirtyPartitionSummaries(active);
      await persistPlacedBlocks();
      await persistRecentQueriedResources();
      await persistPartitionSummaries();
      return result;
    })
      .then((result) => {
        if (session === active) {
          lastCheckpointId = result.checkpointId;
        }
        return result;
      })
      .finally(() => {
        if (inFlightCheckpoint === pending) {
          inFlightCheckpoint = null;
        }
      });
    inFlightCheckpoint = pending;
    return pending;
  }

  function beginClose(): Promise<CloseResult> {
    if (lifecycle === "idle") {
      lifecycle = "closed";
      closeAttempt = Promise.resolve(
        Object.freeze({
          completed: true,
          lastConfirmedCheckpointId: null,
          unconfirmedRequest: false,
          dirty: false,
          error: null,
        })
      );
      return closeAttempt;
    }
    const active = session;
    if (active === null) {
      throw new MinecraftSpatialError(
        "closed",
        "spatial memory has no open session to close"
      );
    }
    lifecycle = "closing";
    closeAttempt = (async () => {
      clearSubscriptions();
      changeQueue.length = 0;
      // Wait for admitted ingestions and any in-flight persistence/checkpoint
      // operations before closing the persistence channel so late writes cannot
      // race shutdown.
      await ingestChain.catch(() => undefined);
      await inFlightCheckpoint?.catch(() => undefined);
      await persistenceChain.catch(() => undefined);
      try {
        unsubscribeMap?.();
      } catch {
        // Subscription release must not prevent closing the persistence channel.
      }
      unsubscribeMap = null;
      try {
        if (placedBlocksDirty && placedBlocksPath !== null) {
          const writer = createLedgerFileWriter(placedBlocksPath, serializePlacedBlocks);
          writer.markDirty(false);
          writer.flush();
        }
        if (recentQueriedResourcesDirty && recentQueriedResourcesPath !== null) {
          const writer = createLedgerFileWriter(
            recentQueriedResourcesPath,
            serializeRecentQueriedResources
          );
          writer.markDirty(false);
          writer.flush();
        }
        return await active.close();
      } finally {
        lifecycle = "closed";
        session = null;
        manager = null;
      }
    })();
    return closeAttempt;
  }

  function close(): Promise<CloseResult> {
    if (closeAttempt !== null) return closeAttempt;
    if (lifecycle === "starting") {
      const pending = initializeAttempt;
      if (pending === null) {
        return beginClose();
      }
      closeAttempt = pending.then(
        () => beginClose(),
        () => beginClose()
      );
      return closeAttempt;
    }
    return beginClose();
  }

  function readDiagnostics(): MinecraftSpatialDiagnostics {
    return Object.freeze({
      initialized: lifecycle === "open",
      closed: lifecycle === "closed",
      sourceEpoch: currentEpoch,
      sessionId,
      backendWorldId: resolved.backendWorldId,
      adapterWorldIdentity: resolved.world.adapterWorldIdentity,
      adapterOwnerId: resolved.adapterOwnerId ?? null,
      worldGeneration: resolved.world.generation,
      pendingChanges:
        session !== null &&
        (session.voxel.hasPendingChanges() ||
          session.corridor.hasPendingChanges() ||
          (placedBlocksPath !== null && placedBlocksDirty) ||
          (recentQueriedResourcesPath !== null && recentQueriedResourcesDirty)),
      lastCheckpointId,
      changeSubscriptions: subscriptions.size,
      changeBatchesDelivered,
      changeBatchesDropped,
      changeDeliveryErrors,
      ingestionRejections,
    });
  }

  function selectStableBaseReference(
    places: readonly {
      readonly place: {
        readonly label: string;
        readonly location:
          | { readonly kind: "exact"; readonly pos: MinecraftBlockPosition }
          | { readonly kind: string };
      };
      readonly placedByAgent: boolean;
    }[],
    containers: readonly { readonly pos: MinecraftBlockPosition }[]
  ): MinecraftBlockPosition | undefined {
    const exactPlaces = places.filter(
      (
        item
      ): item is typeof item & {
        readonly place: { readonly location: { readonly kind: "exact"; readonly pos: MinecraftBlockPosition } };
      } => item.place.location.kind === "exact"
    );
    const beds = exactPlaces.filter((item) => item.place.label.endsWith("_bed"));
    const candidates =
      beds.length > 0
        ? beds
        : exactPlaces.filter((item) => item.place.label === "nether_portal");
    if (candidates.length === 0) return undefined;
    const supportPositions: readonly MinecraftBlockPosition[] = [
      ...exactPlaces
        .filter((item) => !item.place.label.endsWith("_bed") && item.place.label !== "nether_portal")
        .map((item) => item.place.location.pos),
      ...containers.map((container) => container.pos),
    ];
    let best: (typeof candidates)[number] | undefined;
    let bestSupport = -1;
    for (const candidate of candidates) {
      const pos = candidate.place.location.pos;
      const support = supportPositions.filter(
        (other) => Math.hypot(other.x - pos.x, other.z - pos.z) <= 24
      ).length;
      if (best === undefined) {
        best = candidate;
        bestSupport = support;
        continue;
      }
      const bestPos = best.place.location.pos;
      const placedDiff = Number(candidate.placedByAgent) - Number(best.placedByAgent);
      const supportDiff = support - bestSupport;
      const coordDiff = pos.x - bestPos.x || pos.y - bestPos.y || pos.z - bestPos.z;
      if (
        placedDiff > 0 ||
        (placedDiff === 0 && (supportDiff > 0 || (supportDiff === 0 && coordDiff < 0)))
      ) {
        best = candidate;
        bestSupport = support;
      }
    }
    return best === undefined ? undefined : Object.freeze({ ...best.place.location.pos });
  }

  function readSummary(dim: string): MinecraftSpatialMemorySummary {
    if (lifecycle !== "open" || session === null) {
      return Object.freeze({
        initialized: false,
        dim,
        residentSections: 0,
        restoredVoxelBaseline: false,
        stationsAndPlaces: 0,
        containers: 0,
        resources: 0,
        hasRestoredFacts: false,
        staleRestoredEvidence: resolved.staleRestoredEvidence,
      });
    }
    const active = session;
    const persistence = active.getPersistenceState();
    const residentSections = active.voxel.residentSize().sections;
    const restoredVoxelBaseline = persistence.voxelBaselineCheckpointId !== null;
    const places = readPlaceAnchors(active, dim).filter(
      (item) => !isTrackedMobPlace(item.place)
    );
    const containers = [...factPages((after) => active.facts.containers({ dim, after, includeGone: false, limit: 500 }))];
    const resources = resourcePatches.projectDimension(dim);
    const countsByLabel = new Map<string, number>();
    for (const { label } of resources) {
      countsByLabel.set(label, (countsByLabel.get(label) ?? 0) + 1);
    }
    const topResources = [...countsByLabel]
      .sort(([labelA, countA], [labelB, countB]) => countB - countA || labelA.localeCompare(labelB))
      .slice(0, 8)
      .map(([label, count]) => Object.freeze({ label, count }));
    const hasRestoredFacts =
      places.some((item) => item.stale) ||
      containers.some((item) => item.source.sessionId !== sessionId) ||
      resources.some((item) => item.sessionId !== sessionId);
    const stableReference = selectStableBaseReference(places, containers);
    return Object.freeze({
      initialized: true,
      dim,
      residentSections,
      restoredVoxelBaseline,
      stationsAndPlaces: places.length,
      containers: containers.length,
      resources: resources.length,
      topResources: Object.freeze(topResources),
      distinctResourceLabels: countsByLabel.size,
      hasRestoredFacts,
      staleRestoredEvidence: resolved.staleRestoredEvidence,
      ...(stableReference === undefined ? {} : { stableReference }),
    });
  }

  function readRecentlyQueriedResources(
    limit = MAX_RECENT_QUERIED_RESOURCES
  ): readonly MinecraftRecentlyQueriedResource[] {
    if (lifecycle !== "open" || session === null) {
      return Object.freeze([]);
    }
    const { entries, changed } = recentQueriedResources.reconcileAndRead(
      (dim) => resourcePatches.projectDimension(dim),
      limit
    );
    if (changed) {
      recentQueriedResourcesDirty = true;
    }
    return entries;
  }

  const memory: MinecraftSpatialMemory = {
    initialize,
    checkpoint,
    close,
    bindSourceEpoch,
    ingestSnapshot,
    ingestActionResult,
    ingestContainerFact,
    readContainerAnchors,
    readDiagnostics,
    readSummary,
    readRecentlyQueriedResources,
    readVisitedSpatialCells(spaceId) {
      if (lifecycle !== "open" || spaceId === undefined || config.readFootprints === undefined) return [];
      const normalize = (dimension: string) => dimension.trim().toLowerCase().replace(/^minecraft:/, "");
      const dim = normalize(spaceId);
      if (dim.length === 0 || dim.includes(":")) return [];

      const visits = config.readFootprints()
        .filter(({ dimension }) => normalize(dimension) === dim)
        .map(({ position: { x, y, z }, visitedAt }) => ({
          cell: [Math.floor(x), Math.floor(y), Math.floor(z)] as const,
          visitedAt,
        }))
        .sort((a, b) => a.visitedAt - b.visitedAt ||
          a.cell[0] - b.cell[0] || a.cell[1] - b.cell[1] || a.cell[2] - b.cell[2]);
      const cells = new Map<string, readonly [number, number, number]>();
      for (const { cell } of visits) {
        const key = cell.join(",");
        cells.delete(key);
        cells.set(key, cell);
      }
      return [...cells.values()].slice(-4096);
    },
    hasObservedChunk(dim, cx, cz) {
      if (lifecycle !== "open" || session === null) return false;
      if (!Number.isInteger(cx) || !Number.isInteger(cz)) return false;
      const dimension = corridorDimension(dim);
      if (dimension === null) return false;
      const syOrder =
        dimension === "the_nether"
          ? [2, 3, 4, 1, 5, 0, 6, 7]
          : dimension === "the_end"
            ? [3, 4, 2, 5, 1, 0, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
            : [4, 3, 5, 2, 1, 0, -1, -2, -3, -4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19];
      const worldId = session.voxel.worldId;
      for (const sy of syOrder) {
        const residency = session.voxel.sectionResidency({
          worldId,
          dim: dimension,
          cx,
          cz,
          sy,
        }).residency;
        if (residency === "no_record") continue;
        if (residency !== "resident") return true;
        const ref = session.voxel.sectionRef(dimension, cx * 16, sy * 16, cz * 16);
        if (ref !== null && ref.evidence.size > 0) return true;
      }
      return false;
    },
    searchRouteCandidate: (request) => searchRouteCandidate(runtime(), request),
    resolveShaftWaypoints: ({ dim, from, to, maxVerticalStep, collarDescentStep }) =>
      resolveConnectedShaftWaypoints(config.readFootprints?.() ?? [], {
        dimension: dim,
        from,
        to,
        maxVerticalStep,
        ...(collarDescentStep === undefined ? {} : { collarDescentStep }),
        readBlocks: readFootprintBlocks(dim),
      }),
    verifyRouteTransition: (request) =>
      verifyRouteTransition(runtime(), request),
    probeRouteFrontier: (request) => probeRouteFrontier(runtime(), request),
    prepareRouteSections: (sections, signal) =>
      prepareRouteSections(runtime(), sections, signal),
    recordMeasuredStance: (position, dim) =>
      recordMeasuredStance(runtime(), position, dim),
    resolveCorridorRelays: ({ dim, from, to, maxSpacingMeters, maxHops, allowFluid }) => {
      const dimension = corridorDimension(dim);
      if (lifecycle !== "open" || session === null || dimension === null) return null;
      const corridor = session.corridor;
      const fromPoint = corridorBlockPoint(from);
      const toPoint = corridorBlockPoint(to);
      const readBlocks = readFootprintBlocks(dim);
      const allowFluidWaypoints = allowFluid === true;
      const bareCorridorName = (name: string): string => name.replace(/^minecraft:/, "").toLowerCase();
      const isCorridorAir = (bare: string): boolean =>
        bare === "air" || bare === "cave_air" || bare === "void_air";
      const isCorridorFluid = (bare: string): boolean =>
        bare === "water" || bare === "lava" || bare === "bubble_column";
      const isCorridorDoorway = (bare: string): boolean =>
        bare.endsWith("_door") || bare.endsWith("_fence_gate") || bare.endsWith("_trapdoor");
      const isCorridorPassableFixture = (bare: string): boolean =>
        bare === "torch" ||
        bare === "wall_torch" ||
        bare === "soul_torch" ||
        bare === "soul_wall_torch" ||
        bare === "redstone_torch" ||
        bare === "redstone_wall_torch";
      const isCorridorBodyBlocked = (blockName: string): boolean => {
        const bare = bareCorridorName(blockName);
        if (bare === "lava") return true;
        if (isCorridorFluid(bare)) return !allowFluidWaypoints;
        return !isCorridorAir(bare) && !isCorridorDoorway(bare) && !isCorridorPassableFixture(bare);
      };
      const isCorridorFloorUnsupported = (blockName: string): boolean => {
        const bare = bareCorridorName(blockName);
        if (isCorridorAir(bare) || bare === "lava" || isCorridorPassableFixture(bare)) return true;
        return !allowFluidWaypoints && isCorridorFluid(bare);
      };
      const isCorridorCellStandable = (cell: {
        readonly bx: number;
        readonly by: number;
        readonly bz: number;
        readonly anchor: { readonly x: number; readonly y: number; readonly z: number };
      }): boolean => {
        const { anchor } = cell;
        const [feetFact, headFact, floorFact] = readBlocks([
          anchor,
          { x: anchor.x, y: anchor.y + 1, z: anchor.z },
          { x: anchor.x, y: anchor.y - 1, z: anchor.z },
        ]).facts;
        const anchorBlocked =
          (feetFact?.status === "observed" && feetFact.block !== null && isCorridorBodyBlocked(feetFact.block)) ||
          (headFact?.status === "observed" && headFact.block !== null && isCorridorBodyBlocked(headFact.block)) ||
          (floorFact?.status === "observed" && floorFact.block !== null && isCorridorFloorUnsupported(floorFact.block));
        if (!anchorBlocked) return true;
        // Mirror CorridorLattice.resolveStandableWaypoint: stair tread below anchor
        // plus the 8 cells of the 2x2x2 bucket require observed standable feet/head/floor.
        const candidates: MinecraftBlockPosition[] = [
          { x: anchor.x, y: anchor.y - 1, z: anchor.z },
        ];
        for (let dx = 0; dx <= 1; dx += 1) {
          for (let dy = 0; dy <= 1; dy += 1) {
            for (let dz = 0; dz <= 1; dz += 1) {
              candidates.push({
                x: cell.bx * 2 + dx,
                y: cell.by * 2 + dy,
                z: cell.bz * 2 + dz,
              });
            }
          }
        }
        for (const candidate of candidates) {
          const [cFeet, cHead, cFloor] = readBlocks([
            candidate,
            { x: candidate.x, y: candidate.y + 1, z: candidate.z },
            { x: candidate.x, y: candidate.y - 1, z: candidate.z },
          ]).facts;
          if (
            cFeet?.status === "observed" && cFeet.block !== null && !isCorridorBodyBlocked(cFeet.block) &&
            cHead?.status === "observed" && cHead.block !== null && !isCorridorBodyBlocked(cHead.block) &&
            cFloor?.status === "observed" && cFloor.block !== null && !isCorridorFloorUnsupported(cFloor.block)
          ) {
            return true;
          }
        }
        return false;
      };
      const isSegmentBodyBlocked = (
        fromPos: MinecraftBlockPosition,
        toPos: MinecraftBlockPosition
      ): boolean => {
        const distance = Math.hypot(
          toPos.x - fromPos.x,
          toPos.y - fromPos.y,
          toPos.z - fromPos.z
        );
        const steps = Math.max(1, Math.ceil(distance / 0.5));
        const checks: MinecraftBlockPosition[] = [];
        for (let step = 1; step < steps; step += 1) {
          const ratio = step / steps;
          const x = Math.round(fromPos.x + (toPos.x - fromPos.x) * ratio);
          const y = Math.round(fromPos.y + (toPos.y - fromPos.y) * ratio);
          const z = Math.round(fromPos.z + (toPos.z - fromPos.z) * ratio);
          checks.push({ x, y, z }, { x, y: y + 1, z });
        }
        if (checks.length === 0) return false;
        return readBlocks(checks).facts.some(
          (fact) =>
            fact.status === "observed" &&
            fact.block !== null &&
            isCorridorBodyBlocked(fact.block)
        );
      };
      const hasIncomingCorridorEdge = (cell: {
        readonly bx: number;
        readonly by: number;
        readonly bz: number;
      }): boolean => {
        for (let dx = -1; dx <= 1; dx += 1) {
          for (let dy = -1; dy <= 1; dy += 1) {
            for (let dz = -1; dz <= 1; dz += 1) {
              if (dx === 0 && dy === 0 && dz === 0) continue;
              const slot = (dx + 1) * 9 + (dy + 1) * 3 + (dz + 1);
              const direction = slot < 13 ? slot : slot - 1;
              const neighbor = corridor.cell(
                dimension,
                cell.bx - dx,
                cell.by - dy,
                cell.bz - dz
              );
              if (neighbor !== null && (neighbor.outMask & (1 << direction)) !== 0) {
                return true;
              }
            }
          }
        }
        return false;
      };
      const isCorridorEndpointConnected = (
        cell: NonNullable<ReturnType<typeof corridor.cell>>,
        requireOutgoing: boolean
      ): boolean =>
        cell.outMask !== 0 || (!requireOutgoing && hasIncomingCorridorEdge(cell));
      // `CorridorLattice.findStartCell`/`findEndCell` snap purely by distance without
      // checking standability or outgoing/incoming connectivity; snapping to an
      // observed-blocked bucket (e.g. a portal obsidian frame cell) cools the
      // endpoint's incident edges on attempt 0, and snapping `from` to a newly-entered
      // `outMask === 0` dead-end bucket immediately returns `null` even when an active
      // corridor sits one bucket away. Prefer the nearest standable, connected bucket
      // within the same bucket search window (never crossing an observed solid wall
      // for start snaps).
      const selectStandableCorridorEndpoint = (
        point: MinecraftBlockPosition,
        bucketRadius: number,
        maxFallbackDistance: number,
        requireOutgoing: boolean
      ): MinecraftBlockPosition => {
        const bx = Math.floor(point.x / 2);
        const by = Math.floor(point.y / 2);
        const bz = Math.floor(point.z / 2);
        let nearestAny: ReturnType<typeof corridor.cell> = null;
        let nearestAnyDist = Number.POSITIVE_INFINITY;
        let nearestEligible: ReturnType<typeof corridor.cell> = null;
        let nearestEligibleDist = Number.POSITIVE_INFINITY;
        for (let dx = -bucketRadius; dx <= bucketRadius; dx += 1) {
          for (let dy = -bucketRadius; dy <= bucketRadius; dy += 1) {
            for (let dz = -bucketRadius; dz <= bucketRadius; dz += 1) {
              const cell = corridor.cell(dimension, bx + dx, by + dy, bz + dz);
              if (cell === null) continue;
              const dist = Math.hypot(
                cell.anchor.x - point.x,
                cell.anchor.y - point.y,
                cell.anchor.z - point.z
              );
              if (dist < nearestAnyDist) {
                nearestAny = cell;
                nearestAnyDist = dist;
              }
              if (
                dist <= maxFallbackDistance &&
                dist < nearestEligibleDist &&
                isCorridorEndpointConnected(cell, requireOutgoing) &&
                isCorridorCellStandable(cell) &&
                (!requireOutgoing || !isSegmentBodyBlocked(point, cell.anchor))
              ) {
                nearestEligible = cell;
                nearestEligibleDist = dist;
              }
            }
          }
        }
        if (
          nearestAny === null ||
          (isCorridorEndpointConnected(nearestAny, requireOutgoing) &&
            isCorridorCellStandable(nearestAny))
        ) {
          return point;
        }
        return nearestEligible === null ? point : nearestEligible.anchor;
      };
      const resolvedFrom = selectStandableCorridorEndpoint(fromPoint, 1, 3.5, true);
      const resolvedTo = selectStandableCorridorEndpoint(toPoint, 2, Number.POSITIVE_INFINITY, false);
      const isSealedCorridorBlock = (
        fact: ReturnType<typeof readBlocks>["facts"][number]
      ): boolean => {
        if (fact.status !== "observed" || fact.block === null) return false;
        const bare = bareCorridorName(fact.block);
        if (
          isCorridorAir(bare) ||
          isCorridorFluid(bare) ||
          isCorridorDoorway(bare) ||
          isCorridorPassableFixture(bare) ||
          CLIMBABLE_BLOCK_NAMES.has(bare)
        ) {
          return false;
        }
        return true;
      };
      const parseKey = (bucketKey: string): { bx: number; by: number; bz: number } | null => {
        const sep = bucketKey.indexOf("|");
        const parts = (sep >= 0 ? bucketKey.slice(sep + 1) : bucketKey).split(",");
        if (parts.length !== 3) return null;
        const bx = Number(parts[0]);
        const by = Number(parts[1]);
        const bz = Number(parts[2]);
        return Number.isInteger(bx) && Number.isInteger(by) && Number.isInteger(bz)
          ? { bx, by, bz }
          : null;
      };
      let bestTruncatedPrefix: ReturnType<typeof corridor.resolveCorridorRelays> = null;
      let bestTruncatedDistance = Number.POSITIVE_INFINITY;
      let lastTruncatedSignature: string | null = null;
      const endpointDistance = (point: MinecraftBlockPosition): number =>
        Math.hypot(point.x - resolvedTo.x, point.y - resolvedTo.y, point.z - resolvedTo.z);
      const hasSealedVerticalEdge = (
        bucketKeys: readonly string[]
      ): { readonly fromBucketKey: string; readonly toBucketKey: string } | null => {
        for (let i = 0; i + 1 < bucketKeys.length; i += 1) {
          const fromKey = bucketKeys[i]!;
          const toKey = bucketKeys[i + 1]!;
          const fromCoords = parseKey(fromKey);
          const toCoords = parseKey(toKey);
          if (fromCoords === null || toCoords === null) continue;
          const fromCell = corridor.cell(dimension, fromCoords.bx, fromCoords.by, fromCoords.bz);
          const toCell = corridor.cell(dimension, toCoords.bx, toCoords.by, toCoords.bz);
          if (fromCell === null || toCell === null) continue;
          if (isSealedVerticalStep(readBlocks, fromCell.anchor, toCell.anchor, isSealedCorridorBlock)) {
            return { fromBucketKey: fromKey, toBucketKey: toKey };
          }
        }
        return null;
      };
      // `CorridorLattice.resolveCorridorRelays` caps internal blocked-cell cooling
      // retries per call (`MAX_CORRIDOR_RELAY_RETRIES`). In dense mines with several
      // parallel sealed branches, one call can exhaust those retries and fall back to
      // a short attempt-0 prefix while the cooled edges already clear the path for the
      // next round. Continue bounded rounds while a truncated prefix is returned and
      // new branches are still being cooled, preserving the closest valid prefix if no
      // complete corridor survives.
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const plan = corridor.resolveCorridorRelays({
          dim: dimension,
          from: resolvedFrom,
          to: resolvedTo,
          ...(maxSpacingMeters === undefined ? {} : { maxSpacingMeters }),
          ...(maxHops === undefined ? {} : { maxHops }),
          ...(allowFluid === undefined ? {} : { allowFluid }),
        });
        if (plan === null) return bestTruncatedPrefix;
        if (plan.bucketKeys.length < 2) return bestTruncatedPrefix ?? plan;
        const blockedEdge = hasSealedVerticalEdge(plan.bucketKeys);
        if (blockedEdge !== null) {
          corridor.reportCorridorBlocked({
            dim: dimension,
            fromBucketKey: blockedEdge.fromBucketKey,
            toBucketKey: blockedEdge.toBucketKey,
            reason: "blocked_geometry",
          });
          continue;
        }
        const lastWaypoint = plan.waypoints[plan.waypoints.length - 1];
        const remainingToTarget = lastWaypoint === undefined ? 0 : endpointDistance(lastWaypoint);
        if (remainingToTarget <= 6) return plan;
        if (remainingToTarget < bestTruncatedDistance) {
          bestTruncatedPrefix = plan;
          bestTruncatedDistance = remainingToTarget;
        }
        const signature = `${plan.bucketKeys[0]}->${plan.bucketKeys[plan.bucketKeys.length - 1]}#${plan.bucketKeys.length}`;
        if (signature === lastTruncatedSignature) return bestTruncatedPrefix;
        lastTruncatedSignature = signature;
      }
      return bestTruncatedPrefix;
    },
    reportCorridorSegmentBlocked: ({ dim, fromBucketKey, toBucketKey, reason }) => {
      const dimension = corridorDimension(dim);
      if (lifecycle !== "open" || session === null || dimension === null) return;
      session.corridor.reportCorridorBlocked({
        dim: dimension,
        fromBucketKey,
        toBucketKey,
        reason,
      });
    },
    recordCorridorTransition: ({
      dim,
      position,
      observedAt,
      operationId,
      isDoorway,
      bidirectional,
      maxGapMs,
    }) => {
      const dimension = corridorDimension(dim);
      if (lifecycle !== "open" || session === null || dimension === null) return;
      session.corridor.recordMeasuredTransition({
        dim: dimension,
        position: corridorBlockPoint(position),
        observedAt,
        ...(operationId === undefined ? {} : { operationId }),
        ...(isDoorway === undefined ? {} : { isDoorway }),
        ...(bidirectional === undefined ? {} : { bidirectional }),
        ...(maxGapMs === undefined ? {} : { maxGapMs }),
      });
    },
    queryCorridorEntries: ({ dim, reference, minVerticalSpan, limit }) => {
      const dimension = corridorDimension(dim);
      if (lifecycle !== "open" || session === null || dimension === null) return [];
      return session.corridor.queryCorridorEntries({
        dim: dimension,
        reference: corridorBlockPoint(reference),
        ...(minVerticalSpan === undefined ? {} : { minVerticalSpan }),
        ...(limit === undefined ? {} : { limit }),
      });
    },
    queryNearestCorridor: ({ dim, target, reference, maxRadius }) => {
      const dimension = corridorDimension(dim);
      if (lifecycle !== "open" || session === null || dimension === null) return null;
      return session.corridor.queryNearestCorridor({
        dim: dimension,
        target: corridorBlockPoint(target),
        ...(reference === undefined ? {} : { reference: corridorBlockPoint(reference) }),
        ...(maxRadius === undefined ? {} : { maxRadius }),
      });
    },
    pruneCorridorLattice: (options = {}) => {
      if (lifecycle !== "open" || session === null) return null;
      const { dim: rawDim, ...rest } = options;
      const dimension = rawDim === undefined ? undefined : corridorDimension(rawDim);
      if (dimension === null) {
        return Object.freeze({
          prunedCells: 0,
          protectedBridgeCells: 0,
          protectedDeepShaftCells: 0,
          byDim: Object.freeze({}),
        });
      }
      const result = session.corridor.pruneExpiredSingleVisitCells({
        ...rest,
        ...(dimension === undefined ? {} : { dim: dimension }),
        currentSessionOfflineMs: rest.currentSessionOfflineMs ?? offlinePausedMs,
      });
      return Object.freeze({
        ...result,
        byDim: Object.freeze({ ...result.byDim }),
      });
    },
    createScope: scopeFor,
    createWorldBinding: () =>
      createSpatialWorldBinding(currentConfig(), currentEpoch, sessionId),

    async describe(
      query: SpatialDescribeQuery,
      context: SpatialFactsContext
    ): Promise<SpatialDescribeResult> {
      assertContextMatches(query.scope, context);
      context.signal?.throwIfAborted();
      const description: SpatialSpaceDescription = Object.freeze({
        spaceId: query.scope.spaceId,
        representation: SPATIAL_REPRESENTATION,
        frame: spatialFrame(),
        capabilities: capabilitiesFor(),
        changeSubscription: true,
        limitations: Object.freeze([
          `backend: ${MINECRAFT_SPATIAL_BACKEND.packageName}@${MINECRAFT_SPATIAL_BACKEND.packageVersion} (${MINECRAFT_SPATIAL_BACKEND.commit})`,
          "Only cells actually observed by B04 or a confirmed B05 readback are present; unobserved cells stay unknown.",
          "Block names are exact on the observed cell, but block-state properties may be incomplete.",
          "Container contents remain host-led; the spatial backend stores the shell anchor only.",
          "Geometric adjacency is not actor reachability, traversability or action authorization.",
          "Evidence restored from disk is reported STALE until re-observed; it is never treated as current.",
          "Reads are bounded by partitions, elements, bytes and wall time; budget-limited scope stays unscanned.",
          "Only bounds-3d metric windows and topology seed/hop neighbourhoods are supported; object-geometry and 2D reads are unsupported.",
          "Metric reads accept at most 1024 cells per axis plus up to 8 blocks of halo.",
          "Committed sections are prepared within the read budget; failed loads report unreadable or not-resident ranges.",
          "Only observed cells are returned; occluded or never-scanned cells cannot be distinguished once B04 reports them as unknown.",
          "No room, cave, fortress or building interpretation is performed here.",
        ]),
      });
      return Object.freeze({
        providerId: resolved.providerId,
        spaces: Object.freeze([description]),
        diagnostics: EMPTY_DIAGNOSTICS,
      });
    },

    async readWindow(
      query: SpatialReadWindowQuery,
      context: SpatialFactsContext
    ): Promise<SpatialReadWindowResult> {
      assertContextMatches(query.scope, context);
      const active = runtime();
      const limits = readLimits(query.limits);
      if (query.target.kind === "topology-neighborhood") {
        return readTopologyNeighborhood(
          active,
          query.scope,
          query.target,
          query.fields,
          limits,
          context.signal
        );
      }
      if (query.target.kind === "metric-window") {
        return readMetricWindow(
          active,
          query.scope,
          query.target,
          query.fields,
          limits,
          context.signal
        );
      }
      throw new DomainProviderError(
        "unsupported_operation",
        "the Minecraft voxel backend has no object-geometry read"
      );
    },

    async validateRefs(
      query: SpatialValidateRefsQuery,
      context: SpatialFactsContext
    ): Promise<SpatialValidateRefsResult> {
      assertContextMatches(query.scope, context);
      const active = runtime();
      const timeoutMs = clampi(
        query.timeoutMs ?? SPATIAL_FACTS_LIMITS.defaultOperationTimeoutMs,
        1,
        SPATIAL_FACTS_LIMITS.maxTimeoutMs
      );
      return validateSpatialRefs(
        active,
        query.scope,
        query.dependencies,
        timeoutMs,
        context.signal
      );
    },

    async subscribeChanges(
      listener: SpatialChangeListener,
      context: SpatialFactsContext
    ): Promise<SpatialSubscription> {
      if (typeof listener !== "function") {
        throw new DomainProviderError(
          "invalid_input",
          "spatial change listener must be a function"
        );
      }
      assertContextMatches(context.spatialScope, context);
      const token = Symbol("spatial-subscription");
      subscriptions.set(token, {
        token,
        spaceId: context.spatialScope.spaceId,
        listener,
      });
      return Object.freeze({
        close: async () => {
          subscriptions.delete(token);
        },
      });
    },

    async searchAnchors(
      query: MinecraftSpatialAnchorSearchQuery,
      context: SpatialFactsContext
    ): Promise<MinecraftSpatialAnchorSearchResult> {
      const activeSession = assertContextMatches(query.scope, context);
      context.signal?.throwIfAborted();
      const trimmedQuery = query.query?.trim();
      const strippedQuery =
        trimmedQuery !== undefined && trimmedQuery.length > 0
          ? stripSpatialCoordinateClauses(trimmedQuery)
          : undefined;
      const hasQueryFilter = strippedQuery !== undefined && strippedQuery.length > 0;
      const recallsWaypoints = hasQueryFilter && matchesSpatialTopologyOrWaypointQuery(strippedQuery);
      const recallsStairLandmarks = hasQueryFilter && matchesSpatialStairLandmarkQuery(strippedQuery);
      const recallsFortress = hasQueryFilter && matchesSpatialFortressQuery(strippedQuery);
      const tokens = expandSpatialAnchorTokens(strippedQuery);
      const explicitMobSpeciesTokens = hasQueryFilter
        ? tokens.filter((token) => isTrackedMobSpecies(token))
        : [];
      const explicitMobSpeciesQuery = hasExplicitTrackedMobToken(explicitMobSpeciesTokens);
      const recallsMobs =
        hasQueryFilter &&
        matchesSpatialMobOverviewQuery(strippedQuery) &&
        !explicitMobSpeciesQuery;
      if (hasQueryFilter && tokens.length === 0 && !recallsWaypoints && !recallsMobs) {
        return anchorSearchResult([], 0, []);
      }
      const dim = query.scope.spaceId;
      const limit = clampi(query.limit ?? 24, 1, 64);
      const center =
        query.center !== undefined && query.center.length >= 3
          ? query.center
          : undefined;
      const { category: categoryFilter, maxDistance: requestedMaxDistance, minCount: requestedMinCount } = query;
      const minCount = requestedMinCount !== undefined && Number.isFinite(requestedMinCount) && requestedMinCount > 1
        ? requestedMinCount
        : 1;
      const maxDistance =
        center !== undefined && requestedMaxDistance !== undefined &&
        Number.isFinite(requestedMaxDistance) && requestedMaxDistance > 0
          ? requestedMaxDistance
          : undefined;
      const matchesCategory = (category: SpatialAnchorFact["category"]) =>
        categoryFilter === undefined || categoryFilter === "all" || categoryFilter === category;
      const rawQueryTerms = hasQueryFilter
        ? [...new Set(
            strippedQuery.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter((term) =>
              term.length >= 2 &&
              term !== "or" && term !== "and" && term !== "not" &&
              term !== "place" && term !== "container" && term !== "waypoint" &&
              term !== "all" && term !== "observed" && term !== "self_placed" &&
              term !== "self" && term !== "placed" && term !== "near" &&
              term !== "around" && term !== "at" && term !== "between"
            )
          )]
        : [];
      const scoreMatch = (label: string, category: SpatialAnchorFact["category"], origin: SpatialAnchorOrigin): number => {
        if (!hasQueryFilter) return 0;
        const originWords = origin === "self_placed" ? "self_placed self placed" : "observed";
        const haystack = `${label} ${category} ${originWords}`.toLowerCase();
        let score = 0;
        for (const term of rawQueryTerms) {
          if (haystack.includes(term)) score += 1;
        }
        return score;
      };
      const matchesTokens = (
        label: string, category: SpatialAnchorFact["category"], origin: SpatialAnchorOrigin, isWaypoint = false,
      ): boolean => {
        if (!hasQueryFilter) return true;
        const originWords = origin === "self_placed" ? "self_placed self placed" : "observed";
        const haystack = `${label} ${category} ${originWords}`.toLowerCase();
        return tokens.some((token) => {
          if (recallsFortress && token === "place") return isWaypoint;
          if (recallsFortress && token === "container") return category === "container";
          return haystack.includes(token);
        });
      };
      const candidates: Array<{ readonly fact: MinecraftSpatialAnchorFact; readonly distSq: number; readonly relevance: number }> = [];
      const addCandidate = (
        fact: MinecraftSpatialAnchorFact & { readonly coordinates: readonly [number, number, number] },
        relevance = 0,
      ): void => {
        if ((fact.observedCount ?? 1) < minCount) return;
        const [x, y, z] = fact.coordinates;
        const distSq = center === undefined
          ? 0
          : (x + 0.5 - center[0]!) ** 2 + (y + 0.5 - center[1]!) ** 2 + (z + 0.5 - center[2]!) ** 2;
        if (maxDistance === undefined || Math.round(Math.sqrt(distSq) * 10) / 10 <= maxDistance) {
          candidates.push({ fact: Object.freeze(fact), distSq, relevance });
        }
      };
      const containerPosKeys = new Set<string>();
      for (const container of factPages((after) => activeSession.facts.containers({
        dim,
        after,
        includeGone: false,
        limit: 500,
      }))) {
        const { x, y, z } = container.pos;
        containerPosKeys.add(coordinateKey(container.pos));
        if (!matchesCategory("container")) continue;
        const label = containerBlockName(container) ?? "container";
        const origin = container.hostData?.placedByAgent === true ? "self_placed" : "observed";
        if (!matchesTokens(label, "container", origin)) continue;
        addCandidate({
          id: container.id,
          category: "container",
          label,
          coordinates: Object.freeze([x, y, z]),
          observedAt: container.observedAt,
          stale: container.source.sessionId !== sessionId,
          origin,
        }, scoreMatch(label, "container", origin));
      }
      for (const { place, observedAt, stale, placedByAgent } of readPlaceAnchors(activeSession, dim)) {
        if (place.location.kind !== "exact") continue;
        const category = place.kind === "station" ? "station" : "place";
        if (!matchesCategory(category)) continue;
        const { x, y, z } = place.location.pos;
        if (containerPosKeys.has(coordinateKey(place.location.pos)) &&
            STATION_BLOCKS.has(place.label) && isContainerAnchorBlock(place.label)) {
          // Already surfaced as a container anchor (e.g. furnace).
          continue;
        }
        const origin = placedByAgent ? "self_placed" : "observed";
        const note =
          typeof place.hostData?.note === "string" && place.hostData.note.length > 0
            ? place.hostData.note
            : undefined;
        const isTrackedMob = isTrackedMobPlace(place);
        if (isTrackedMob && !hasQueryFilter) continue;
        const isWaypoint = placedByAgent && place.kind === "place" && place.hostData?.kind === "waypoint";
        const searchLabel = `${place.label} ${place.kind}${isWaypoint ? " waypoint" : ""}${isTrackedMob ? " animal mob" : ""} ${note ?? ""}`;
        if (isTrackedMob && explicitMobSpeciesQuery) {
          const normalizedMobLabel = place.label.toLowerCase();
          if (!explicitMobSpeciesTokens.some((token) => normalizedMobLabel.includes(token))) {
            continue;
          }
        } else if (
          !(recallsWaypoints && isWaypoint) &&
          !(recallsMobs && isTrackedMob) &&
          !matchesTokens(searchLabel, category, origin, isWaypoint)
        ) {
          continue;
        }
        addCandidate({
          id: place.id,
          category,
          label: place.label,
          coordinates: Object.freeze([x, y, z]),
          observedAt,
          stale,
          origin,
          ...(note === undefined ? {} : { note }),
        }, scoreMatch(searchLabel, category, origin));
      }
      let cachedFootprints: readonly MinecraftFootprintFact[] | undefined;
      let footprintsLoaded = false;
      const getFootprints = (): readonly MinecraftFootprintFact[] | undefined => {
        if (!footprintsLoaded) {
          footprintsLoaded = true;
          cachedFootprints = config.readFootprints?.();
        }
        return cachedFootprints;
      };
      const nearestObservedBiomeFor = (coords: readonly number[]): string | null => {
        if (coords.length < 3) return null;
        const list = getFootprints();
        if (list === undefined || list.length === 0) return null;
        const targetDim = dim.trim().toLowerCase().replace(/^minecraft:/, "");
        let bestDistSq = 24 * 24;
        let bestBiome: string | null = null;
        for (const fp of list) {
          if (typeof fp.biome !== "string") continue;
          const biomeName = fp.biome.trim().toLowerCase().replace(/^minecraft:/, "");
          if (biomeName.length === 0) continue;
          const fpDim = fp.dimension.trim().toLowerCase().replace(/^minecraft:/, "");
          if (fpDim !== targetDim) continue;
          const dx = fp.position.x - coords[0]!;
          const dy = fp.position.y - coords[1]!;
          const dz = fp.position.z - coords[2]!;
          const distSq = dx * dx + dy * dy + dz * dz;
          if (distSq <= bestDistSq) {
            bestDistSq = distSq;
            bestBiome = biomeName;
          }
        }
        return bestBiome;
      };
      if (matchesCategory("resource")) {
        for (const resource of resourcePatches.projectDimension(dim, center)) {
          const isStairLandmark = resource.label.endsWith("_stairs") || resource.label === "spawner";
          if (!(recallsStairLandmarks && isStairLandmark) && !matchesTokens(resource.label, "resource", "observed")) continue;
          let note = resource.note;
          if (
            resource.label === "warped_fungus" ||
            resource.label === "crimson_fungus"
          ) {
            const nearbyBiome = nearestObservedBiomeFor(resource.coordinates);
            const fungusNote =
              nearbyBiome !== null
                ? `near observed biome ${nearbyBiome}; lone ${resource.label} can also grow outside its namesake forest`
                : `lone ${resource.label} can also grow in the other Nether forest; confirm biome via nylium/stem or self.biome`;
            note = note === undefined ? fungusNote : `${note}; ${fungusNote}`;
          }
          const fact = {
            id: resource.id,
            category: "resource" as const,
            label: resource.label,
            coordinates: resource.coordinates,
            observedAt: resource.observedAt,
            stale: resource.sessionId !== sessionId,
            origin: "observed" as const,
            ...(note === undefined ? {} : { note }),
          };
          // L5 0.1.0 rejects enumerable keys outside the frozen anchor contract.
          for (const key of ["approximateRadius", "observedCount", "patchCount", "span"] as const) {
            const value = resource[key];
            if (value === undefined) continue;
            Object.defineProperty(fact, key, {
              value,
              enumerable: SPATIAL_ANCHOR_FACT_KEYS.some((supported: string) => supported === key),
            });
          }
          addCandidate(fact, scoreMatch(resource.label, "resource", "observed"));
        }
      }
      const recallsShafts = !hasQueryFilter || matchesSpatialShaftQuery(strippedQuery);
      const recallsDecks = !hasQueryFilter || recallsWaypoints || recallsFortress;
      const footprints = matchesCategory("place") && (recallsShafts || recallsDecks)
        ? getFootprints()
        : undefined;
      const footprintCenter = center === undefined ? undefined : { x: center[0]!, y: center[1]!, z: center[2]! };
      if (footprints !== undefined && recallsShafts) {
        const shaftProximity = footprintCenter === undefined ? undefined
          : { x: Math.floor(footprintCenter.x), y: Math.floor(footprintCenter.y), z: Math.floor(footprintCenter.z) };
        const extent = summarizeVisitedExtent(footprints, {
          dimension: dim,
          ...(shaftProximity === undefined ? {} : { shaftProximity }),
          readBlocks: readFootprintBlocks(dim),
        });
        const activeShaft =
          extent === null
            ? null
            : extent.deepestEntry !== undefined
              ? { entry: extent.deepestEntry, deepest: extent.deepest }
              : extent.connectedShaft !== undefined
                ? { entry: extent.connectedShaft.entry, deepest: extent.connectedShaft.deepest }
                : null;
        if (activeShaft !== null) {
          const entry = activeShaft.entry.position;
          const waypoints = activeShaft.entry.waypoints ?? [];
          const shaftDeepest = activeShaft.deepest;
          const addLandmark = (
            kind: "entry" | "waypoint" | "deepest",
            { x, y, z }: MinecraftBlockPosition,
            note: string,
            suffix = ""
          ) => {
            addCandidate({
              id: `footprint:shaft_${kind}:${dim}${suffix}`,
              category: "place",
              label: `visited_shaft_${kind}`,
              coordinates: Object.freeze([x, y, z]),
              observedAt: shaftDeepest.visitedAt,
              stale: shaftDeepest.stale,
              note,
            });
          };
          const via = waypoints.length === 0
            ? ""
            : ` via ${waypoints.map(({ x, y, z }) => `@(${x},${y},${z})`).join(", ")}`;
          addLandmark("entry", entry, `connected shaft mouth to deepest y=${shaftDeepest.position.y}${via}`);
          for (const [index, waypoint] of waypoints.slice(0, 2).entries()) {
            addLandmark("waypoint", waypoint, `connected shaft relay between entry y=${entry.y} and deepest y=${shaftDeepest.position.y}`, `:${index}`);
          }
          addLandmark("deepest", shaftDeepest.position, `deepest visited stance, entry @(${entry.x},${entry.y},${entry.z})`);
        }
      }
      if (footprints !== undefined && recallsDecks) {
        const decks = summarizeVisitedDecks(footprints, {
          dimension: dim,
          center: footprintCenter,
          readBlocks: readFootprintBlocks(dim),
        });
        for (const [index, { nearest, minY, maxY, bucketCount, spanX, spanZ, access }] of decks.entries()) {
          const { x, y, z } = nearest.position;
          const band = minY === maxY ? String(minY) : `${minY}..${maxY}`;
          const accessNote = access === undefined ? "" : `; observed access candidate @(${access.x},${access.y},${access.z})`;
          const deckNote = `visited elevation band y=${band}, ${bucketCount} visited buckets, span ${spanX}x${spanZ}m${accessNote}`;
          const deckScore = scoreMatch(`visited_deck ${deckNote}`, "place", "observed");
          addCandidate({
            id: `footprint:deck:${dim}:${index}`,
            category: "place",
            label: "visited_deck",
            coordinates: Object.freeze([x, y, z]),
            observedAt: nearest.visitedAt,
            stale: nearest.stale,
            note: deckNote,
          }, hasQueryFilter && deckScore === 0 ? -1 : deckScore);
        }
      }
      candidates.sort((left, right) => {
        if (hasQueryFilter && left.relevance !== right.relevance) {
          return right.relevance - left.relevance;
        }
        if (left.distSq !== right.distSq) {
          return left.distSq - right.distSq;
        }
        if (left.fact.stale !== right.fact.stale) {
          return left.fact.stale ? 1 : -1;
        }
        return right.fact.observedAt - left.fact.observedAt;
      });
      const totalMatched = candidates.length;
      const relevanceByFact = new Map(candidates.map(({ fact, relevance }) => [fact, relevance]));
      const anchors = candidates.map(({ fact }) => fact);
      const allLabelCounts = countAnchorLabels(anchors);
      const labelCounts = allLabelCounts.slice(0, 32);
      const groups = new Map<string, {
        nearest: MinecraftSpatialAnchorFact;
        second?: MinecraftSpatialAnchorFact;
        largest: MinecraftSpatialAnchorFact;
      }>();
      for (const fact of anchors) {
        const key = `${fact.category}:${fact.label}`;
        const group = groups.get(key);
        if (group === undefined) {
          groups.set(key, { nearest: fact, largest: fact });
          continue;
        }
        group.second ??= fact;
        if ((fact.observedCount ?? 1) > (group.largest.observedCount ?? 1)) group.largest = fact;
      }
      const implicitMasonry = new Set([...STRUCTURAL_BULK_RESOURCE_BLOCKS].filter((label) =>
        !isExplicitStructuralBulkQuery(strippedQuery, label)
      ));
      const isDeferred = (fact: MinecraftSpatialAnchorFact) =>
        (fact.category === "resource" && implicitMasonry.has(fact.label)) ||
        (hasQueryFilter && (relevanceByFact.get(fact) ?? 0) < 0);
      // Each group ranks its nearest, largest, and second-nearest patches before the remainder.
      // Implicit masonry and unqueried synthetic decks come after the main results and have no remainder.
      const tiers = new Map<MinecraftSpatialAnchorFact, number>();
      for (const group of groups.values()) {
        const deferred = isDeferred(group.nearest);
        const first = deferred ? 4 : 0;
        tiers.set(group.nearest, first);
        if (group.largest !== group.nearest) tiers.set(group.largest, first + 1);
        if ((deferred || allLabelCounts.length > 1) && group.second !== undefined && !tiers.has(group.second)) {
          tiers.set(group.second, first + 2);
        }
      }
      const ranked: MinecraftSpatialAnchorFact[][] = [[], [], [], [], [], [], []];
      for (const fact of anchors) {
        const tier = tiers.get(fact);
        if (tier !== undefined) ranked[tier]!.push(fact);
        else if (!isDeferred(fact)) ranked[3]!.push(fact);
      }
      const results = ranked.flat().slice(0, limit);
      if (isRecordableResourceQuery(strippedQuery)) {
        const resourceMatches = results.flatMap((fact) =>
          fact.category === "resource" &&
          !isDeferred(fact) &&
          fact.coordinates.length >= 3
            ? [
                {
                  id: fact.id,
                  label: fact.label,
                  coordinates: [
                    fact.coordinates[0]!,
                    fact.coordinates[1]!,
                    fact.coordinates[2]!,
                  ] as const,
                  ...(fact.observedCount === undefined
                    ? {}
                    : { observedCount: fact.observedCount }),
                  ...(fact.patchCount === undefined
                    ? {}
                    : { patchCount: fact.patchCount }),
                },
              ]
            : []
        );
        if (
          resourceMatches.length > 0 &&
          recentQueriedResources.recordMatches(dim, resourceMatches, Date.now())
        ) {
          recentQueriedResourcesDirty = true;
        }
      }
      return anchorSearchResult(results, totalMatched, labelCounts);
    },

    async readPartitionSummaries(
      query: MinecraftReadPartitionSummariesQuery,
      context: SpatialFactsContext
    ): Promise<MinecraftReadPartitionSummariesResult> {
      assertContextMatches(query.scope, context);
      context.signal?.throwIfAborted();
      if (lifecycle !== "open" || session === null) {
        return Object.freeze({
          summaries: Object.freeze([]),
          truncated: false,
          totalPartitions: 0,
          diagnostics: EMPTY_DIAGNOSTICS,
        });
      }
      const active = session;
      const dim = query.scope.spaceId;
      if (partitionSummaries.backfillFromSqlite(resolved.databasePath, resolved.backendWorldId) > 0) {
        partitionSummariesDirty = true;
      }
      syncDirtyPartitionSummaries(active, true);
      context.signal?.throwIfAborted();
      const maxPartitions = Math.max(
        1,
        Math.min(
          SPATIAL_FACTS_LIMITS.maxPartitionsPerRead,
          Math.floor(query.maxPartitions ?? SPATIAL_FACTS_LIMITS.maxPartitionsPerRead)
        )
      );
      const footprints = config.readFootprints?.();
      const projected = partitionSummaries.projectDimension({
        dim,
        frameRef: query.scope.frameRef,
        currentSessionId: sessionId,
        staleRestoredEvidence: resolved.staleRestoredEvidence,
        ...(query.center === undefined ? {} : { center: query.center }),
        ...(footprints === undefined ? {} : { footprints }),
        maxPartitions,
      });
      return Object.freeze({
        summaries: projected.summaries,
        truncated: projected.truncated,
        totalPartitions: projected.totalPartitions,
        diagnostics: Object.freeze({
          completeness: projected.truncated ? "partial" : "complete",
          failedProviderIds: Object.freeze([]),
          notQueriedProviderIds: Object.freeze([]),
          truncated: projected.truncated,
          issues: Object.freeze([]),
        }),
      });
    },

    async markPlace(
      request: MinecraftSpatialMarkPlaceWriteRequest
    ): Promise<MinecraftSpatialMarkPlaceWriteResult> {
      if (lifecycle !== "open" || session === null) {
        throw new MinecraftSpatialError(
          "not_initialized",
          "spatial memory is not open"
        );
      }
      const active = session;
      const trimmedName = request.name.trim();
      if (trimmedName.length === 0) {
        throw new TypeError("waypoint name must be a non-empty string");
      }
      const id = waypointPlaceId(request.dim, trimmedName);
      let existing: PlaceFact | undefined;
      for (const place of factPages((after) =>
        active.facts.places({ dim: request.dim, after, includeGone: true })
      )) {
        if (place.id === id) {
          existing = place;
          break;
        }
      }
      const baseNow =
        request.observedAt !== undefined && Number.isFinite(request.observedAt)
          ? Math.floor(request.observedAt)
          : Date.now();
      const existingMax =
        existing === undefined
          ? 0
          : Math.max(existing.observedAt, existing.goneAt ?? 0);
      const observedAt = Math.max(baseNow, existingMax + 1);
      const provenance = { source: "agent_action", sessionId };

      const persistFacts = (): Promise<boolean> => persistFactChanges(active);

      if (request.action === "remove") {
        if (existing === undefined || existing.gone) {
          return Object.freeze({
            outcome: "not_found" as const,
            id,
            name: existing?.label ?? trimmedName,
            dimension: request.dim,
            position: null,
            note: null,
            observedAt: baseNow,
            persisted: true,
          });
        }
        active.facts.markPlaceGone(id, {
          observedAt,
          source: provenance,
        });
        const persisted = await persistFacts();
        return Object.freeze({
          outcome: "removed" as const,
          id,
          name: existing.label,
          dimension: request.dim,
          position:
            existing.location.kind === "exact"
              ? { ...existing.location.pos }
              : null,
          note:
            typeof existing.hostData?.note === "string" &&
            existing.hostData.note.length > 0
              ? existing.hostData.note
              : null,
          observedAt,
          persisted,
        });
      }

      if (
        request.position === undefined ||
        !Number.isFinite(request.position.x) ||
        !Number.isFinite(request.position.y) ||
        !Number.isFinite(request.position.z)
      ) {
        throw new TypeError("waypoint position must be a finite {x, y, z} coordinate");
      }
      const pos: MinecraftBlockPosition = {
        x: Math.floor(request.position.x),
        y: Math.floor(request.position.y),
        z: Math.floor(request.position.z),
      };
      const trimmedNote = request.note?.trim();
      const note =
        trimmedNote !== undefined && trimmedNote.length > 0
          ? trimmedNote
          : undefined;
      const hostData = {
        kind: "waypoint",
        placedByAgent: true,
        ...(note === undefined ? {} : { note }),
      };
      const wasActive = existing !== undefined && !existing.gone;
      active.facts.upsertPlace({
        id,
        kind: "place",
        label: trimmedName,
        worldId: resolved.backendWorldId,
        dim: request.dim,
        location: { kind: "exact", pos },
        observedAt,
        source: provenance,
        gone: false,
        hostData,
      });
      const persisted = await persistFacts();
      return Object.freeze({
        outcome: wasActive ? ("updated" as const) : ("created" as const),
        id,
        name: trimmedName,
        dimension: request.dim,
        position: pos,
        note: note ?? null,
        observedAt,
        persisted,
      });
    },

    listRememberedEndCrystals(dim: string): readonly MinecraftRememberedEndCrystal[] {
      if (lifecycle !== "open" || session === null) return [];
      const active = session;
      return [...factPages((after) => active.facts.places({ dim, after }))]
        .flatMap<MinecraftRememberedEndCrystal>((place) => {
          if (!isEndCrystalPlace(place) || place.location.kind !== "exact") return [];
          const note =
            typeof place.hostData?.note === "string" && place.hostData.note.length > 0
              ? place.hostData.note
              : undefined;
          return [{
            position: { ...place.location.pos },
            observedAt: place.observedAt,
            ...(note === undefined ? {} : { note }),
          }];
        });
    },

    async markEndCrystalGone(
      dim: string,
      position: MinecraftBlockPosition,
      observedAt?: number
    ): Promise<boolean> {
      if (lifecycle !== "open" || session === null) return false;
      return enqueue(async () => {
        const active = session;
        if (active === null) return false;
        const target = {
          x: Math.floor(position.x),
          y: Math.floor(position.y),
          z: Math.floor(position.z),
        };
        const matches = [...factPages((after) =>
          active.facts.places({ dim, after })
        )].filter((place) => {
          if (!isEndCrystalPlace(place) || place.location.kind !== "exact") return false;
          const { x, y, z } = place.location.pos;
          return Math.max(
            Math.abs(x - target.x),
            Math.abs(y - target.y),
            Math.abs(z - target.z)
          ) <= 2;
        });
        if (matches.length === 0) return false;
        const at =
          observedAt !== undefined && Number.isFinite(observedAt)
            ? Math.floor(observedAt)
            : Date.now();
        const evidence = {
          observedAt: at,
          source: { source: "agent_action", sessionId },
        };
        for (const place of matches) {
          active.facts.markPlaceGone(place.id, evidence);
        }
        await persistFactChanges(active);
        return true;
      });
    },

    summarizeTrackedMobs(dim: string): readonly MinecraftSpatialAnchorCount[] {
      if (lifecycle !== "open" || session === null) return Object.freeze([]);
      const counts = new Map<string, number>();
      for (const place of factPages((after) => session!.facts.places({ dim, after }))) {
        if (!isTrackedMobPlace(place)) continue;
        counts.set(place.label, (counts.get(place.label) ?? 0) + 1);
      }
      return Object.freeze(
        [...counts.entries()]
          .sort(([labelA, countA], [labelB, countB]) => countB - countA || labelA.localeCompare(labelB))
          .map(([label, count]) => Object.freeze({ category: "place" as const, label, count }))
      );
    },

    async markTrackedMobGone(
      dim: string,
      target: {
        readonly uuid?: string;
        readonly entityId?: string;
      },
      observedAt?: number
    ): Promise<boolean> {
      if (lifecycle !== "open" || session === null) return false;
      const targetUuid = normalizeEntityUuid(target.uuid);
      const targetEntityId =
        typeof target.entityId === "string" && target.entityId.trim().length > 0
          ? target.entityId.trim()
          : null;
      if (targetUuid === null && targetEntityId === null) return false;
      return enqueue(async () => {
        const active = session;
        if (active === null) return false;
        const matches = [
          ...factPages((after) =>
            active.facts.places(
              targetUuid !== null ? { after } : { dim, after }
            )
          ),
        ].filter((place) => {
          if (!isTrackedMobPlace(place)) return false;
          if (targetUuid !== null) {
            return normalizeEntityUuid(place.hostData?.uuid) === targetUuid;
          }
          return (
            place.dim === dim &&
            place.hostData?.sessionId === sessionId &&
            place.hostData?.entityId === targetEntityId
          );
        });
        if (matches.length === 0) return false;
        const at =
          observedAt !== undefined && Number.isFinite(observedAt)
            ? Math.floor(observedAt)
            : Date.now();
        let changed = false;
        for (const place of matches) {
          const marked = active.facts.markPlaceGone(place.id, {
            observedAt: Math.max(at, place.observedAt + 1),
            source: { source: "agent_action", sessionId },
          });
          if (marked.outcome === "updated") changed = true;
          missedMobChecks.delete(place.id);
        }
        if (changed) await persistFactChanges(active);
        return changed;
      });
    },

    isCellAgentPlaced(
      dim: string,
      position: MinecraftBlockPosition,
      expectedBlock?: string
    ): boolean {
      if (lifecycle !== "open" || session === null) return false;
      if (
        !Number.isFinite(position.x) ||
        !Number.isFinite(position.y) ||
        !Number.isFinite(position.z)
      ) {
        return false;
      }
      const key = `${dim}:${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`;
      const recorded = placedBlocks.get(key);
      if (recorded === undefined) return false;
      if (expectedBlock === undefined) return true;
      return recorded === expectedBlock.replace(/^minecraft:/, "").toLowerCase();
    },
  };
  visionSeams.set(memory, {
    ingestVisionBatch,
    bindSourceContext,
    readCellEvidence,
  });
  return memory;
}
