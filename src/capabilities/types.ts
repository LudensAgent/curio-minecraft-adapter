/**
 * B10 non-navigation Minecraft capability contracts.
 *
 * These are Adapter-private task contracts: the caller supplies the exact
 * target, method limits, budget and authorization. A result separates what was
 * requested, what the SDK reported, what was measured in the world, and what
 * could not be known. They are not L4 operation identities, not L6 skills and
 * not a second navigation/operation system.
 */

import type {
  MinecraftActionPort,
  MinecraftActionResult,
  MinecraftMoveDirection,
} from "../actions/types.ts";
import type { MinecraftContainerFact } from "../inventory/types.ts";
import type {
  MinecraftCarriedEdibleItem,
  MinecraftCarriedFoodTotals,
} from "../perception/food.ts";
import type {
  MinecraftFootprintDirection,
  MinecraftFootprintFact,
  MinecraftFootprintSurfaceState,
} from "../spatial/footprints.ts";
import type {
  MinecraftSpatialCoverageBounds,
  MinecraftSpatialCoverageResult,
} from "../spatial/coverage.ts";
import type { MinecraftSpatialAnchorCount } from "../spatial/anchor-counts.ts";
import type {
  MinecraftRememberedEndCrystal,
  MinecraftSpatialAnchorSearchResult,
  MinecraftSpatialMarkPlaceAction,
  MinecraftSpatialMarkPlaceWriteRequest,
  MinecraftSpatialMarkPlaceWriteResult,
  SpatialAnchorSearchQuery,
} from "../spatial/memory.ts";
import type {
  MinecraftCorridorEntryFact,
  MinecraftCorridorProximityFact,
  MinecraftCorridorRelayPlan,
  MinecraftRouteSearchRequest,
  MinecraftRouteSearchResult,
} from "../spatial/navigation-types.ts";
import type {
  SpatialFactsContext,
  SpatialScope,
} from "@ludensagent/cognitive-resources/spatial/contracts";
import type { MinecraftBlockReadResult, MinecraftEntityPathBarrier } from "../perception/blocks.ts";
import type {
  MinecraftBlockPosition,
  MinecraftObservationSnapshot,
  MinecraftObservationSnapshot as Snapshot,
  MinecraftSnapshotOptions,
  MinecraftVec3,
} from "../perception/snapshot.ts";
import type {
  MinecraftCompassDirection,
  MinecraftNavigationBudget,
  MinecraftTravelArrival,
  MinecraftTravelRequest,
  MinecraftTravelResult,
  MinecraftTravelStatus,
} from "../navigation/types.ts";

export type MinecraftCapabilityVec3 = MinecraftVec3;

export type MinecraftCapabilityStatus =
  /** The requested target effect was measured. */
  | "completed"
  /** Some progress or a partial measurement, but the target is not confirmed. */
  | "partial"
  /** Evidence, precondition or authorization prevents the action. */
  | "blocked"
  /** The request was invalid or unauthorized; no side effect started. */
  | "rejected"
  | "cancelled"
  /** A side effect may have happened but its outcome could not be read back. */
  | "unknown"
  /** A required owner/seam (navigation, spatial) is not available. */
  | "unavailable";

export interface MinecraftCapabilityScope {
  readonly worldIdentity: string;
  readonly worldGeneration: string;
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
  readonly ownerId: string | null;
}

export interface MinecraftCapabilityActionRef {
  readonly actionId: string;
  readonly actionType: MinecraftActionResult["actionType"];
  readonly status: MinecraftActionResult["status"];
  readonly stopReason: string | null;
}

export interface MinecraftCapabilityResultBase {
  readonly status: MinecraftCapabilityStatus;
  readonly stopReason: string | null;
  readonly summary: string;
  readonly startedAt: number;
  readonly returnedAt: number;
  readonly scope: MinecraftCapabilityScope;
  readonly beforeCaptureId: string | null;
  readonly afterCaptureId: string | null;
  readonly actions: readonly MinecraftCapabilityActionRef[];
  readonly diagnostics: readonly string[];
}

/** The B05 actions a B10 capability may call; the port stays the source of truth. */
export type MinecraftCapabilityActions = Pick<
  MinecraftActionPort,
  | "blocking"
  | "look"
  | "pressKeys"
  | "mineCell"
  | "placeCell"
  | "interact"
  | "useItem"
  | "useItemHold"
  | "hitEntity"
  | "equip"
  | "dismount"
  | "floating"
  | "steerVehicle"
> &
  Partial<Pick<MinecraftActionPort, "moveStep" | "retreatStride" | "walkWaypoints" | "jumpTo" | "pillarStep" | "shieldGuard" | "floatGuard" | "fishCast">>;

export interface MinecraftCapabilityIdentity {
  readonly worldIdentity: string;
  readonly ownerId?: string;
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
}

/** The narrow adapter surface a capability owns. */
export interface MinecraftCapabilityBody {
  readonly actions: MinecraftCapabilityActions;
  captureSnapshot(options?: MinecraftSnapshotOptions): Snapshot;
  readEnvironmentIdentity(): MinecraftCapabilityIdentity;
  readBlocks(positions: readonly MinecraftBlockPosition[]): MinecraftBlockReadResult;
  /** Optional bounded read-only scan of already-loaded blocks matching an exact name. */
  findObservedBlocks?(request: {
    readonly block: string;
    readonly center: MinecraftBlockPosition;
    readonly maxRadius: number;
    readonly maxResults: number;
  }): readonly MinecraftBlockPosition[];
  /** Optional host-owned container contents ledger (only containers opened/operated by the Agent). */
  readContainerFacts?(): readonly MinecraftContainerFact[];
  /** Optional host-owned visited-footprint ledger (only grounded online stances). */
  readFootprints?(): readonly MinecraftFootprintFact[];
}

/**
 * The narrow B08 surface capabilities may propagate evidence to. It is the
 * same MinecraftSpatialMemory owner used by navigation/composition; the port
 * never exposes a map, section or session.
 */
export interface MinecraftCapabilitySpatialPort {
  ingestSnapshot(snapshot: MinecraftObservationSnapshot): Promise<{
    readonly ok: boolean;
    readonly accepted?: number;
    readonly gaps?: number;
  }>;
  createScope?(spaceId: string): SpatialScope;
  searchAnchors?(
    query: SpatialAnchorSearchQuery & {
      readonly category?: MinecraftSpatialQueryCategory;
      readonly maxDistance?: number;
      readonly minCount?: number;
    },
    context: SpatialFactsContext
  ): Promise<MinecraftSpatialAnchorSearchResult & { readonly preFiltered?: boolean }>;
  searchRouteCandidate?(
    request: MinecraftRouteSearchRequest
  ): Promise<MinecraftRouteSearchResult>;
  /** Read-only traversed vertical shaft/corridor entries near a reference. */
  queryCorridorEntries?(request: {
    readonly dim: string;
    readonly reference: MinecraftBlockPosition;
    readonly minVerticalSpan?: number;
    readonly limit?: number;
  }): readonly MinecraftCorridorEntryFact[];
  /** Read-only nearest traversed corridor point with optional directed reachability. */
  queryNearestCorridor?(request: {
    readonly dim: string;
    readonly target: MinecraftBlockPosition;
    readonly reference?: MinecraftBlockPosition;
    readonly maxRadius?: number;
  }): MinecraftCorridorProximityFact | null;
  /** Read-only directed corridor relay check between two positions. */
  resolveCorridorRelays?(request: {
    readonly dim: string;
    readonly from: MinecraftBlockPosition;
    readonly to: MinecraftBlockPosition;
    readonly maxSpacingMeters?: number;
    readonly maxHops?: number;
    readonly allowFluid?: boolean;
  }): MinecraftCorridorRelayPlan | null;
  /** Records one measured grounded stance transition into the disposable corridor lattice. */
  recordCorridorTransition?(input: {
    readonly dim: string;
    readonly position: MinecraftBlockPosition;
    readonly observedAt: number;
    readonly operationId?: string;
    readonly isDoorway?: boolean;
    readonly bidirectional?: boolean;
    readonly maxGapMs?: number;
  }): void;
  markPlace?(
    request: MinecraftSpatialMarkPlaceWriteRequest
  ): Promise<MinecraftSpatialMarkPlaceWriteResult>;
  isCellAgentPlaced?(
    dim: string,
    position: MinecraftBlockPosition,
    expectedBlock?: string
  ): boolean;
  /** Read-only chunk-level check for whether any vertical section in `(cx, cz)` has observed evidence. */
  hasObservedChunk?(dim: string, cx: number, cz: number): boolean;
  /** Remembered (active) `end_crystal` anchors in one dimension. */
  listRememberedEndCrystals?(dim: string): readonly MinecraftRememberedEndCrystal[];
  /** Mark remembered `end_crystal` anchors near a destroyed crystal as gone. */
  markEndCrystalGone?(
    dim: string,
    position: MinecraftBlockPosition,
    observedAt?: number
  ): Promise<boolean>;
  /** Remembered (active) tracked mob species counts in one dimension. */
  summarizeTrackedMobs?(dim: string): readonly MinecraftSpatialAnchorCount[];
  /** Immediately mark a tracked mob record as gone (e.g. after confirmed kill). */
  markTrackedMobGone?(
    dim: string,
    target: {
      readonly uuid?: string;
      readonly entityId?: string;
    },
    observedAt?: number
  ): Promise<boolean>;
}

/** The narrow B09 surface approach may delegate to. */
export interface MinecraftCapabilityNavigation {
  travelTo(request: MinecraftTravelRequest): Promise<MinecraftTravelResult>;
}

export interface MinecraftCapabilityDependencies {
  readonly body: MinecraftCapabilityBody;
  /** Required by `approach`; land approach never gets a second pathfinder. */
  readonly navigation?: MinecraftCapabilityNavigation;
  /** The same B08 owner; portal exit captures are ingested when present. */
  readonly spatial?: MinecraftCapabilitySpatialPort;
  /** Trusted composition generation; informational and scope-frozen. */
  readonly worldGeneration?: string;
  /** Wall clock seam for tests; never fabricates game time. */
  readonly now?: () => number;
}

/* ------------------------------------------------------------------ approach */

export type MinecraftApproachTarget =
  | { readonly kind: "cell"; readonly position: MinecraftBlockPosition }
  | { readonly kind: "feet"; readonly position: MinecraftCapabilityVec3 }
  | {
      readonly kind: "entity";
      readonly entityId: number;
      readonly expectedName?: string;
      /** When true only the current-view crosshair target satisfies the target. */
      readonly requireCurrentView?: boolean;
    };

export type MinecraftApproachArrival =
  | { readonly kind: "exact" }
  | {
      readonly kind: "near";
      readonly radius: number;
      readonly metric?: "horizontal" | "3d";
    };

export interface MinecraftApproachRequest {
  readonly delegationId: string;
  readonly target: MinecraftApproachTarget;
  readonly arrival?: MinecraftApproachArrival;
  readonly budget?: MinecraftNavigationBudget;
  readonly signal?: AbortSignal;
}

export interface MinecraftApproachResult extends MinecraftCapabilityResultBase {
  readonly delegationId: string;
  readonly status: MinecraftCapabilityStatus;
  readonly navigationStatus: MinecraftTravelStatus | null;
  readonly targetEvidence: "current_view" | "local_sensor" | "caller" | null;
  readonly target: MinecraftCapabilityVec3 | null;
  readonly targetEntityId: number | null;
  readonly position: MinecraftCapabilityVec3 | null;
  readonly distanceToTarget: number | null;
  readonly onGround: boolean | null;
}

/* ------------------------------------------------------------------- descend */

export interface MinecraftDescendRequest {
  /** Exact landing feet cell. */
  readonly target: MinecraftBlockPosition;
  /** Maximum allowed vertical drop in blocks (1-16). */
  readonly maxDrop: number;
  readonly maxDurationMs?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftDescendResult extends MinecraftCapabilityResultBase {
  readonly target: MinecraftBlockPosition;
  readonly startPosition: MinecraftCapabilityVec3 | null;
  readonly position: MinecraftCapabilityVec3 | null;
  readonly onGround: boolean | null;
  readonly supportBlock: string | null;
  readonly dropAchieved: number | null;
  readonly landingCell: MinecraftBlockPosition | null;
}

/* ------------------------------------------------------------------- retreat */

export interface MinecraftRetreatRequest {
  /** Optional observed entity id to move away from. */
  readonly fromEntityId?: number;
  /** Optional explicit 3D origin position to move away from. */
  readonly fromPosition?: MinecraftCapabilityVec3;
  /** Requested horizontal separation distance in blocks (2-16, default 6). */
  readonly distance?: number;
  /** Maximum wall-clock duration in milliseconds (400-15000, default 4000). */
  readonly maxDurationMs?: number;
  /** Whether to sprint during the retreat step (default true). */
  readonly sprint?: boolean;
  readonly signal?: AbortSignal;
}

export interface MinecraftRetreatResult extends MinecraftCapabilityResultBase {
  readonly fromEntityId: number | null;
  readonly fromPosition: MinecraftCapabilityVec3 | null;
  readonly targetDistance: number;
  readonly startPosition: MinecraftCapabilityVec3 | null;
  readonly position: MinecraftCapabilityVec3 | null;
  readonly onGround: boolean | null;
  readonly distanceAchieved: number | null;
  readonly distanceFromOrigin: number | null;
}

/* ---------------------------------------------------------------------- swim */

export type MinecraftSwimMode = "water_point" | "dry_shore" | "surface";

export interface MinecraftSwimRequest {
  readonly mode: MinecraftSwimMode;
  /** Required for water_point/dry_shore; forbidden for surface. */
  readonly target?: MinecraftCapabilityVec3;
  readonly maxDurationMs?: number;
  readonly maxActions?: number;
  /** Horizontal distance from the start position (1-64, default 16). */
  readonly maxDistance?: number;
  /** Minimum oxygen floor (0–19) for water_point and dry_shore. Ignored in surface mode. */
  readonly minOxygen?: number;
  /** Keep treading in water after completion or a time or action budget stop. Defaults to true for surface and water_point. */
  readonly holdSurface?: boolean;
  /** Sustained posture ceiling in milliseconds (1,000–120,000; default 60,000). */
  readonly maxHoldMs?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftSwimResult extends MinecraftCapabilityResultBase {
  readonly mode: MinecraftSwimMode;
  readonly target: MinecraftCapabilityVec3 | null;
  readonly position: MinecraftCapabilityVec3 | null;
  readonly onGround: boolean | null;
  readonly inWater: boolean | null;
  readonly floating?: boolean | null;
  readonly surfaced: boolean | null;
  /** The eye cell is a water/fluid block, not merely "not air". */
  readonly submerged: boolean | null;
  readonly dryFooting: boolean | null;
  readonly oxygen: number | null;
  readonly enteredWater: boolean;
  readonly distanceToTarget: number | null;
  /** Target-mode completion: the requested point/shore was measured. */
  readonly arrived: boolean;
  /** Dry-shore completion on an observed solid support; never true in water. */
  readonly landed: boolean;
}

/* ------------------------------------------------------------------- vehicle */

export interface MinecraftMountVehicleRequest {
  readonly entityId: number;
  readonly expectedName?: string;
  /** Maximum distance from the body to the vehicle (1-6, default 4). */
  readonly maxDistance?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftVehicleFact {
  readonly entityId: string;
  readonly name: string | null;
  readonly type: string | null;
  readonly position: MinecraftCapabilityVec3 | null;
  readonly velocity: MinecraftCapabilityVec3 | null;
  readonly observedAt: number;
}

export interface MinecraftVehicleHullFacts {
  readonly cells: number;
  readonly blocked: number;
  readonly unknown: number;
  /** Null when any hull cell is unreadable; never a guessed clearance. */
  readonly clear: boolean | null;
}

export interface MinecraftVehicleResult extends MinecraftCapabilityResultBase {
  readonly riding: boolean | null;
  readonly vehicle: MinecraftVehicleFact | null;
  readonly position: MinecraftCapabilityVec3 | null;
  readonly onGround: boolean | null;
  /** Bounded 3x3x2 hull read around the ridden vehicle; null when not riding. */
  readonly hull: MinecraftVehicleHullFacts | null;
}

export interface MinecraftDriveVehicleRequest {
  /** Ordered caller-supplied waypoints; mutually exclusive with direction + distance. */
  readonly route?: readonly MinecraftCapabilityVec3[];
  /**
   * Frozen compass bearing; mutually exclusive with route. Combined with
   * distance it drives toward a single measured endpoint, never a chosen route.
   */
  readonly direction?: MinecraftCompassDirection;
  /** Bearing distance in blocks (1-256); required with direction. */
  readonly distance?: number;
  /** Horizontal arrival tolerance per waypoint (0.5-4, default 1.5). */
  readonly arrivalRadius?: number;
  readonly maxDurationMs?: number;
  readonly maxActions?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftDriveVehicleResult extends MinecraftCapabilityResultBase {
  readonly riding: boolean | null;
  readonly vehicleEntityId: string | null;
  readonly startPosition: MinecraftCapabilityVec3 | null;
  readonly position: MinecraftCapabilityVec3 | null;
  readonly waypointIndex: number;
  readonly waypointsReached: number;
  readonly waypointsTotal: number;
  readonly distanceTravelled: number | null;
}

export interface MinecraftPlaceVehicleRequest {
  readonly item: string;
  readonly inventorySlot?: number;
  readonly target: MinecraftBlockPosition & { readonly expectedBlock?: string };
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftPlaceVehicleResult extends MinecraftCapabilityResultBase {
  readonly item: string;
  readonly spawnedEntityId: number | null;
  readonly position: MinecraftCapabilityVec3 | null;
}

export interface MinecraftDismountVehicleRequest {
  readonly timeoutMs?: number;
  readonly recover?: boolean;
  readonly recoverTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftDismountVehicleResult extends MinecraftCapabilityResultBase {
  readonly dismounted: boolean | null;
  readonly recovered: boolean;
  readonly vehicleEntityId: string | null;
  readonly recoveredItem: string | null;
  readonly position: MinecraftCapabilityVec3 | null;
}

/* -------------------------------------------------------------------- flight */

export interface MinecraftGlideRequest {
  readonly target: MinecraftCapabilityVec3;
  /** Horizontal/3D arrival tolerance at landing (1-16, default 4). */
  readonly arrivalRadius?: number;
  /** Rocket use requires explicit authorization and a hard maximum. */
  readonly rockets?: { readonly allow: boolean; readonly max: number };
  readonly maxDurationMs?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftGlideResult extends MinecraftCapabilityResultBase {
  /** Null only when the request target was invalid. */
  readonly target: MinecraftCapabilityVec3 | null;
  readonly startPosition: MinecraftCapabilityVec3 | null;
  readonly position: MinecraftCapabilityVec3 | null;
  readonly landed: boolean;
  readonly crashed: boolean;
  readonly rocketsUsed: number;
  readonly distanceToTarget: number | null;
  readonly flightDistance: number | null;
  readonly velocity: MinecraftCapabilityVec3 | null;
  readonly pitch: number | null;
  readonly healthLost: number | null;
}

/* -------------------------------------------------------------------- portal */

export type MinecraftPortalKind = "nether_portal" | "end_portal" | "end_gateway";

export interface MinecraftPortalObservationFacts {
  readonly position: MinecraftBlockPosition;
  readonly status: "observed" | "not_loaded" | "unknown";
  readonly block: string | null;
  /** Block-state properties when the SDK exposes them (for example axis). */
  readonly properties: Readonly<Record<string, unknown>> | null;
  readonly kind: MinecraftPortalKind | null;
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly observedAt: number;
  readonly source: "local_sensor";
  readonly diagnostic?: string;
}

export interface MinecraftPortalFactsResult {
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly worldIdentity: string;
  readonly capturedAt: number;
  readonly observations: readonly MinecraftPortalObservationFacts[];
}

export interface MinecraftActivatePortalRequest {
  /** Exact frame block observed before ignition. */
  readonly frame: MinecraftBlockPosition;
  readonly expectedFrameBlock: string;
  /** Exact interior cell that must become the active portal block. */
  readonly portalCell: MinecraftBlockPosition;
  readonly expectedPortal: "nether_portal" | "end_portal";
  /** Caller-supplied ignition item (for example flint_and_steel). */
  readonly item: string;
  readonly inventorySlot?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftActivatePortalResult extends MinecraftCapabilityResultBase {
  readonly frame: MinecraftBlockPosition;
  readonly frameBefore: string | null;
  readonly portalCell: MinecraftBlockPosition;
  readonly portalBefore: string | null;
  readonly portalAfter: string | null;
  readonly expectedPortal: "nether_portal" | "end_portal";
  readonly activated: boolean;
}

export interface MinecraftTraversePortalRequest {
  /** Exact entrance block; the caller has already chosen and observed it. */
  readonly entrance: MinecraftBlockPosition;
  readonly expectedBlock: MinecraftPortalKind;
  /** Bound on entering and waiting for the dimension transition (1000-60000). */
  readonly maxWaitMs?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftPortalTransition {
  readonly fromDimension: string;
  readonly toDimension: string;
  readonly fromSourceEpoch: number;
  readonly toSourceEpoch: number;
  readonly observedAt: number;
}

export interface MinecraftTraversePortalResult extends MinecraftCapabilityResultBase {
  readonly entrance: MinecraftBlockPosition;
  readonly expectedBlock: MinecraftPortalKind;
  readonly entered: boolean;
  readonly transition: MinecraftPortalTransition | null;
  readonly position: MinecraftCapabilityVec3 | null;
  readonly onGround: boolean | null;
  readonly supportBlock: string | null;
  readonly exitFeetBlock: string | null;
  readonly bodyInPortal: boolean | null;
  /** Result of propagating the exit capture to the optional B08 owner. */
  readonly spatialIngest?: "accepted" | "rejected" | "unavailable";
}

/* ------------------------------------------------------------------- editing */

export interface MinecraftEditAuthorization {
  readonly edit: true;
  /** Hard cap on side-effecting edit actions for one call (1-128). */
  readonly maxActions?: number;
}

export type MinecraftExcavationDirection = "N" | "NE" | "E" | "SE" | "S" | "SW" | "W" | "NW";

export interface MinecraftExcavateRequest {
  /** Required for `tunnel` (8 compass directions) and `stairs_down`/`stairs_up` (cardinal); optional for `shaft_down`. */
  readonly direction?: MinecraftExcavationDirection;
  /** `tunnel` stays level; `stairs_down` (or alias `stairs`) descends 1 block/step; `stairs_up` ascends 1 block/step; `shaft_down` digs vertically beneath feet (-1 Y/step). */
  readonly mode: "tunnel" | "stairs_down" | "stairs_up" | "stairs" | "shaft_down";
  /** Number of steps along the frozen direction (1-32), or vertical layers for `shaft_down`. Stairs require N, E, S, or W. */
  readonly length: number;
  readonly authorization: MinecraftEditAuthorization;
  /** Exact tool; the adapter never selects a replacement. */
  readonly tool?: { readonly item: string; readonly inventorySlot?: number };
  /**
   * Optional caller-authorized solid block item to place beneath a step when
   * support is air or water (never lava). Omitted by default: without it,
   * excavation never places blocks and stops with `support_missing`.
   */
  readonly floorBlock?: { readonly item: string; readonly inventorySlot?: number };
  /**
   * Optional caller-specified block names (e.g. `["iron_ore", "diamond_ore"]`).
   * When any such block is physically exposed in or immediately adjacent to the
   * excavated column, excavation stops cleanly and reports its coordinates.
   */
  readonly stopOnBlocks?: readonly string[];
  /**
   * Optional caller-specified horizontal/3D distance in [2, 16] blocks.
   * When an unoccluded, unobstructed hostile entity enters this range (or closes
   * in if already present at start), excavation stops cleanly with `observed_hostile`.
   */
  readonly stopOnHostileDistance?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftExposedBlockFact {
  readonly block: string;
  readonly position: MinecraftBlockPosition;
}

export type MinecraftExcavateLocalClassification =
  | "ascending_stair"
  | "descending_stair"
  | "elevated_walkway"
  | "solid"
  | "open_air"
  | "drop_or_cavern"
  | "liquid"
  | "gravity_block"
  | "unloaded";

/** Objective geometry of one cardinal direction around the final stance. */
export interface MinecraftExcavateDirectionProfile {
  /** Compass label of the probed direction (e.g. "W"). */
  readonly direction: string;
  readonly classification: MinecraftExcavateLocalClassification;
}

/**
 * Read-only four-direction geometry sample attached when excavation stops
 * blocked or partial. It reports facts only and never chooses a direction.
 */
export interface MinecraftExcavateLocalProfile {
  readonly origin: MinecraftBlockPosition;
  readonly ahead: MinecraftExcavateDirectionProfile;
  readonly behind: MinecraftExcavateDirectionProfile;
  readonly left: MinecraftExcavateDirectionProfile;
  readonly right: MinecraftExcavateDirectionProfile;
}

export interface MinecraftExcavateResult extends MinecraftCapabilityResultBase {
  readonly direction: MinecraftExcavationDirection | null;
  readonly mode: "tunnel" | "stairs_down" | "stairs_up" | "stairs" | "shaft_down";
  readonly startCell: MinecraftBlockPosition | null;
  readonly cells: readonly MinecraftBlockPosition[];
  readonly planned: number;
  readonly stepsCompleted: number;
  readonly residual: number;
  readonly lastBlock: string | null;
  /** Notable physically exposed blocks observed adjacent to the excavated shaft. */
  readonly exposedBlocks?: readonly MinecraftExposedBlockFact[];
  /** Present only when the run stopped with status `blocked` or `partial`. */
  readonly localProfile?: MinecraftExcavateLocalProfile;
}

export interface MinecraftPlaceBlockRequest {
  readonly position: MinecraftBlockPosition;
  readonly item: string;
  /** Exact slot; required by B05 unless this item is already held. */
  readonly inventorySlot?: number;
  readonly support: MinecraftBlockPosition;
  readonly face: "up" | "down" | "north" | "south" | "east" | "west";
  readonly authorization: MinecraftEditAuthorization;
  readonly signal?: AbortSignal;
}

export interface MinecraftPlaceBlockResult extends MinecraftCapabilityResultBase {
  readonly position: MinecraftBlockPosition;
  readonly beforeBlock: string | null;
  readonly placedBlock: string | null;
  readonly item: string;
  readonly consumed: number | null;
}

export interface MinecraftPlaceTorchRequest {
  readonly position: MinecraftBlockPosition;
  readonly support?: MinecraftBlockPosition;
  readonly face?: "up" | "down" | "north" | "south" | "east" | "west";
  readonly authorization: MinecraftEditAuthorization;
  /** Exact slot; required by B05 unless a torch is already held. */
  readonly inventorySlot?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftPlaceTorchResult extends MinecraftCapabilityResultBase {
  readonly position: MinecraftBlockPosition;
  readonly alreadySatisfied: boolean;
  readonly placed: boolean;
  readonly consumed: number | null;
}

export interface MinecraftPillarRequest {
  /** Exact placeable block item name; never auto-chosen by the adapter. */
  readonly item: string;
  /** Exact inventory slot containing `item`, optional unless disambiguating stacks. */
  readonly inventorySlot?: number;
  /** Number of vertical pillar steps to attempt (1-4, default 1). */
  readonly steps?: number;
  readonly authorization: MinecraftEditAuthorization;
  readonly signal?: AbortSignal;
}

export interface MinecraftPillarResult extends MinecraftCapabilityResultBase {
  readonly item: string;
  readonly requestedSteps: number;
  readonly stepsCompleted: number;
  readonly placedCells: readonly MinecraftBlockPosition[];
  readonly endPosition: MinecraftCapabilityVec3 | null;
  readonly consumed: number | null;
}

export interface MinecraftPlantRequest {
  /** Exact planting item, optionally prefixed with minecraft:. */
  readonly item: string;
  readonly count?: number;
  readonly maxRadius?: number;
  /** Bare support cells or empty plant cells, in caller order. */
  readonly positions?: readonly MinecraftBlockPosition[];
  readonly minSpacing?: number;
  /** Exact source slot for the first placement. */
  readonly inventorySlot?: number;
  readonly stopOnHostileDistance?: number;
  readonly authorization: MinecraftEditAuthorization;
  readonly signal?: AbortSignal;
}

export interface MinecraftPlantResult extends MinecraftCapabilityResultBase {
  readonly item: string;
  readonly requestedCount: number;
  readonly plantedCount: number;
  readonly plantedCells: readonly MinecraftBlockPosition[];
  readonly usedSupportCells: readonly MinecraftBlockPosition[];
  /** Observed decrease in the requested item across the operation. */
  readonly consumedCount: number;
}

export interface MinecraftGatherRequest {
  /** Exact target block name (e.g. "birch_log", "stone", "iron_ore"); never auto-chosen. */
  readonly block: string;
  /** Target number of blocks to mine (1-16, default 1). */
  readonly count?: number;
  /** Horizontal/3D search radius of already-loaded blocks around the player (1-16, default 10). */
  readonly maxRadius?: number;
  /** Only target mature instances of age-staged crops. */
  readonly matureOnly?: boolean;
  /** Exact tool to equip before mining; never auto-chosen or substituted. */
  readonly tool?: { readonly item: string; readonly inventorySlot?: number };
  /** Whether to perform bounded pickup of drops near each mined block (default true). */
  readonly collectDrops?: boolean;
  /**
   * Optional caller-specified distance in [2, 16] blocks. When an unoccluded,
   * unobstructed hostile entity enters this range (or closes in), gather stops
   * cleanly with `observed_hostile`.
   */
  readonly stopOnHostileDistance?: number;
  readonly authorization: MinecraftEditAuthorization;
  readonly signal?: AbortSignal;
}

export interface MinecraftGatherResult extends MinecraftCapabilityResultBase {
  readonly block: string;
  readonly requestedCount: number;
  readonly minedCount: number;
  readonly minedCells: readonly MinecraftBlockPosition[];
  /** Farmland or soul sand observed below mined cells with an empty crop cell above. */
  readonly vacatedSupportCells: readonly MinecraftBlockPosition[];
  readonly collectedItems: Readonly<Record<string, number>>;
}

export type MinecraftToolClass = "pickaxe" | "axe" | "shovel" | "hoe" | "shears" | "none";

export interface MinecraftToolRequirementRequest {
  readonly position: MinecraftBlockPosition;
}

export interface MinecraftToolRequirementResult extends MinecraftCapabilityResultBase {
  readonly position: MinecraftBlockPosition;
  readonly block: string | null;
  readonly required: {
    readonly toolClass: MinecraftToolClass;
    readonly minimumTier: "none" | "wooden" | "stone" | "iron" | "diamond" | "netherite";
  } | null;
  readonly heldItem: string | null;
  readonly heldItemKnown: boolean;
  /** `null` means the held tool state cannot satisfy or refute the requirement. */
  readonly satisfied: boolean | null;
}

/* --------------------------------------------------------------- equipment */

export interface MinecraftHoldItemRequest {
  readonly item: string;
  /** Exact slot; required by B05 unless this item is already held. */
  readonly inventorySlot?: number;
  /** Hand to activate (`"main"` or `"off-hand"`). Defaults to off-hand when equipped in slot 45. */
  readonly hand?: "main" | "off-hand";
  /** Continuous-use time in milliseconds (50-30000). */
  readonly durationMs: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftHoldItemResult extends MinecraftCapabilityResultBase {
  readonly item: string | null;
  readonly durationMs: number | null;
  readonly heldBefore: string | null;
  readonly heldAfter: string | null;
  readonly resourceChanges: readonly {
    readonly item: string;
    readonly before: number | null;
    readonly after: number | null;
    readonly delta: number | null;
  }[];
}

export interface MinecraftFishOnceRequest {
  /** Exact water surface cell to aim at; optional when the caller already aimed (omission casts along current facing). */
  readonly aim?: MinecraftBlockPosition;
  /** Maximum wait time for a bite before reeling in (1000-60000, default 25000). */
  readonly maxWaitMs?: number;
  /** Exact slot; required by B05 unless the rod is already held. */
  readonly inventorySlot?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftFishOnceResult extends MinecraftCapabilityResultBase {
  readonly aim: MinecraftBlockPosition | null;
  /** True when one bounded fishing-rod cast completed. */
  readonly usePerformed: boolean;
  /** True when a bite was observed, false when no bite occurred, null when bite sensing is unsupported. */
  readonly biteObserved: boolean | null;
  /** Observed bite signal source when a bite occurred (`entity_metadata`, `sound_splash`, or `particles`). */
  readonly biteSignal?: string | null;
  /** Observed positive non-rod inventory gains after reeling in. */
  readonly caughtItems?: readonly { readonly item: string; readonly count: number }[];
  /** Observed integer block cell of the settled fishing bobber, when available. */
  readonly bobberPos?: MinecraftBlockPosition | null;
  /** Whether the settled fishing bobber was observed in water (`null` when block state is unobserved). */
  readonly bobberInWater?: boolean | null;
  /** Observed block name at or supporting the settled fishing bobber (`null` when unobserved). */
  readonly bobberBlock?: string | null;
  /** Whether direct sky above the water bobber cell was observed unobstructed (`null` when unobserved). */
  readonly openSky?: boolean | null;
  /** Whether the MC 1.20.1 5x4x5 open-water condition around the bobber was observed (`null` when unobserved). */
  readonly openWater?: boolean | null;
  readonly requestedWaitMs: number | null;
  readonly heldBefore: string | null;
  readonly heldAfter: string | null;
}

/* -------------------------------------------------------------------- facts */

export interface MinecraftDropFact {
  readonly entityId: string;
  readonly item: string;
  readonly count: number;
  readonly position: MinecraftCapabilityVec3 | null;
  readonly distance: number | null;
  readonly observedAt: number;
  readonly captureId: string;
}

export interface MinecraftReadDropsRequest {
  readonly maxDistance?: number;
  /** Restrict facts to one observed item name. */
  readonly item?: string;
}

export interface MinecraftDropFactsResult {
  readonly capturedAt: number;
  readonly captureId: string;
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly drops: readonly MinecraftDropFact[];
  /** False when the capture/entity budget cannot rule out unseen or unidentified drops. */
  readonly complete: boolean;
  /** Sampled entities that did not expose a dropped-item identity. */
  readonly unidentifiedEntities: number;
}

export interface MinecraftPickupRequest {
  readonly entityId: number;
  readonly delegationId: string;
  readonly budget?: MinecraftNavigationBudget;
  readonly signal?: AbortSignal;
  /** Bound on waiting for the inventory/entity readback after arrival (500-5000). */
  readonly confirmMs?: number;
}

export interface MinecraftPickupResult extends MinecraftCapabilityResultBase {
  readonly entityId: number;
  readonly item: string | null;
  readonly collected: number | null;
  readonly pickupObserved: boolean | null;
  readonly position: MinecraftCapabilityVec3 | null;
}

export interface MinecraftSupplyFact {
  readonly item: string;
  readonly have: number | null;
  readonly required: number;
  readonly shortfall: number | null;
}

export interface MinecraftSupplyFactsResult {
  readonly capturedAt: number;
  readonly captureId: string;
  readonly inventoryKnown: boolean;
  readonly facts: readonly MinecraftSupplyFact[];
}

export interface MinecraftFindItemRequest {
  /** Item name or substring to match (case-insensitive). */
  readonly item: string;
  /** Optional target count used only to compute sufficiency facts. */
  readonly count?: number;
  /** Maximum matching containers to return (1-32, default 10). */
  readonly maxContainers?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftFindItemBackpackMatch {
  readonly item: string;
  readonly count: number;
  readonly slots: readonly number[];
}

export interface MinecraftFindItemContainerMatch {
  readonly blockName: string;
  readonly position: MinecraftBlockPosition;
  readonly dimension: string;
  readonly distance: number | null;
  readonly count: number;
  readonly items: readonly { readonly item: string; readonly count: number; readonly slots: readonly number[] }[];
  readonly stale: boolean;
  readonly fromPriorSession?: boolean;
  readonly observedAt: number;
  readonly sufficient?: boolean;
}

export interface MinecraftFindItemUnopenedContainer {
  readonly label: string;
  readonly position: MinecraftBlockPosition;
  readonly distance: number | null;
  readonly stale: boolean;
  readonly observedAt: number;
}

export interface MinecraftFindItemResult extends MinecraftCapabilityResultBase {
  readonly query: string;
  readonly requestedCount: number | null;
  readonly backpackCount: number | null;
  readonly backpackMatches: readonly MinecraftFindItemBackpackMatch[];
  readonly knownContainerTotal: number;
  readonly otherDimensionContainerTotal: number;
  readonly containers: readonly MinecraftFindItemContainerMatch[];
  readonly unopenedContainers: readonly MinecraftFindItemUnopenedContainer[];
}

export type MinecraftSpatialQueryMode = "anchors" | "deepest" | "farthest" | "coverage";

export type MinecraftSpatialQueryCategory =
  | "all"
  | "station"
  | "container"
  | "resource"
  | "place";

export type MinecraftSpatialQueryDimension =
  | "overworld"
  | "the_nether"
  | "the_end";

export interface MinecraftSpatialQueryRequest {
  readonly mode?: MinecraftSpatialQueryMode;
  /** Optional target dimension to query (defaults to current dimension). */
  readonly dimension?: MinecraftSpatialQueryDimension;
  readonly category?: MinecraftSpatialQueryCategory;
  readonly query?: string;
  /** Optional minimum observed block count per anchor (integer, 1–4096). */
  readonly minCount?: number;
  /** Optional maximum 3D distance from `center`, or from current feet when no center is provided. */
  readonly maxDistance?: number;
  readonly limit?: number;
  /** Optional reference center for `anchors`, `deepest`, and `coverage` (defaults to current feet). */
  readonly center?: MinecraftBlockPosition;
  /** Optional horizontal radius for `deepest` (1-512, default 64) or half-size for `coverage` when `bounds` is omitted (1-512, default 256). */
  readonly maxHorizontalDistance?: number;
  /** Optional upper Y bound for `deepest` (e.g. <= 50). */
  readonly maxY?: number;
  /** Required for `farthest`: compass direction or `"any"`. */
  readonly direction?: MinecraftFootprintDirection;
  /** Optional origin for `farthest` (defaults to current feet). */
  readonly origin?: MinecraftBlockPosition;
  /** Optional half-angle cone in degrees for directional `farthest` (5-90, default 35). */
  readonly coneHalfAngleDeg?: number;
  /** Optional Y range filter for `farthest`. */
  readonly yBand?: { readonly min?: number; readonly max?: number };
  /** Exclude flooded visited cells when verified against loaded voxels (default true). */
  readonly excludeFluids?: boolean;
  /** Optional horizontal block box to inspect in `coverage` mode (max 1024 blocks per axis). */
  readonly bounds?: MinecraftSpatialCoverageBounds;
  /** Optional grid cell size in blocks for `coverage` mode (16-256, default 64). */
  readonly cellSize?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftSpatialQueryAnchor {
  readonly category: "station" | "container" | "resource" | "place";
  readonly label: string;
  /** Exact block coordinate for stations, containers, places, and R=0 resources. */
  readonly position?: MinecraftBlockPosition;
  readonly precision?: "exact" | "approximate";
  /** Area reference for R=6 and R=16 resources. Verify an exact block before mining or opening it. */
  readonly approximateCenter?: MinecraftBlockPosition;
  /** Closest remembered member of an approximate resource patch. */
  readonly samplePosition?: MinecraftBlockPosition;
  /** Endpoint of a bounded route probe over remembered geometry. */
  readonly nearestFrontier?: {
    readonly position: MinecraftBlockPosition;
    readonly remainingDistance: number;
    readonly status: "reachable" | "frontier";
  };
  /** Closest measured corridor point near this anchor (read-only proximity fact). */
  readonly nearestCorridor?: {
    readonly nearestPoint: MinecraftBlockPosition;
    readonly distance: number;
    readonly connectedFromReference: "yes" | "no" | "unknown";
  };
  readonly approximateRadius?: number;
  readonly observedCount?: number;
  readonly patchCount?: number;
  readonly span?: { readonly x: number; readonly y: number; readonly z: number };
  readonly note?: string;
  readonly distance: number | null;
  readonly observedAt: number;
  readonly stale: boolean;
  readonly origin?: "self_placed" | "observed";
}

export interface MinecraftSpatialQueryPoint {
  readonly position: MinecraftBlockPosition;
  readonly y: number;
  readonly horizontalDistance: number;
  readonly distance3d?: number;
  readonly along?: number;
  readonly lateral?: number;
  readonly visitedAt: number;
  readonly stale: boolean;
  readonly fromPriorSession: boolean;
  readonly surfaceState: MinecraftFootprintSurfaceState;
  readonly adjacentUnknown?: boolean | null;
}

export interface MinecraftSpatialDeepestReachable {
  readonly position: MinecraftBlockPosition;
  readonly y: number;
  readonly matchesDeepestVisited: boolean;
  readonly probeStatus: string;
}

/** One measured corridor/shaft entrance, read-only and derived from walking. */
export interface MinecraftSpatialCorridorEntry {
  readonly entry: MinecraftBlockPosition;
  /** Lowest measured anchor in the connected vertical corridor component, when known. */
  readonly bottom?: MinecraftBlockPosition;
  readonly distance: number;
  readonly minY: number;
  readonly maxY: number;
  readonly hits: number;
  /** Whether a recorded, unblocked corridor path connects from the caller's stance to `entry`. */
  readonly connectedFromSelf?: "yes" | "no" | "unknown";
}

export interface MinecraftSpatialQueryResult extends MinecraftCapabilityResultBase {
  readonly mode: MinecraftSpatialQueryMode;
  readonly category: MinecraftSpatialQueryCategory;
  readonly query: string | null;
  readonly dimension: string;
  readonly truncated: boolean;
  readonly anchors: readonly MinecraftSpatialQueryAnchor[];
  readonly points?: readonly MinecraftSpatialQueryPoint[];
  readonly deepestReachable?: MinecraftSpatialDeepestReachable | null;
  /** Measured corridor/shaft entries near the query reference (deepest mode). */
  readonly corridorEntries?: readonly MinecraftSpatialCorridorEntry[];
  /** Observed voxel chunk coverage and blank regions (coverage mode). */
  readonly coverage?: MinecraftSpatialCoverageResult;
}

export interface MinecraftSpatialMarkPlaceRequest {
  readonly name: string;
  readonly action?: MinecraftSpatialMarkPlaceAction;
  readonly position?: MinecraftBlockPosition;
  readonly note?: string;
}

export interface MinecraftSpatialMarkPlaceResult extends MinecraftCapabilityResultBase {
  readonly action: MinecraftSpatialMarkPlaceAction;
  readonly outcome: "created" | "updated" | "removed" | "not_found" | "blocked" | "rejected" | "failed";
  readonly name: string;
  readonly dimension: string;
  readonly position: MinecraftBlockPosition | null;
  readonly note: string | null;
  readonly observedAt: number | null;
  readonly persisted: boolean;
}

export interface MinecraftInspectBoxRequest {
  readonly min: MinecraftBlockPosition;
  readonly max: MinecraftBlockPosition;
  /** Include observed air/empty cells in `cells` (default true). */
  readonly includeEmpty?: boolean;
  /** Include filtered block-state properties such as age/moisture/lit/open (default true). */
  readonly includeProperties?: boolean;
}

export interface MinecraftInspectBoxCell {
  readonly position: MinecraftBlockPosition;
  readonly status: "observed" | "occluded" | "not_loaded" | "unknown";
  readonly block?: string;
  readonly empty?: boolean;
  readonly properties?: Readonly<Record<string, string | number | boolean>>;
}

export interface MinecraftInspectBoxCounts {
  readonly total: number;
  readonly observed: number;
  readonly empty: number;
  readonly occluded: number;
  readonly notLoaded: number;
}

export interface MinecraftInspectBoxResult extends MinecraftCapabilityResultBase {
  readonly min: MinecraftBlockPosition;
  readonly max: MinecraftBlockPosition;
  readonly dimension: string;
  readonly counts: MinecraftInspectBoxCounts;
  readonly cells: readonly MinecraftInspectBoxCell[];
}

export interface MinecraftEngageTargetSpec {
  readonly entityId: number;
  readonly expectedName?: string;
  readonly maxSwings?: number;
}

/** What to do when one caller-selected target is temporarily unavailable. */
export type MinecraftEngageUnavailablePolicy = "stop" | "skip";

export interface MinecraftEngageTargetOutcome {
  readonly entityId: number;
  readonly expectedName: string | null;
  readonly status: MinecraftCapabilityStatus;
  readonly stopReason: string | null;
  readonly summary: string;
  readonly swings: number;
  readonly hitsConfirmed: number;
  readonly targetRemoved: boolean;
  readonly finalDistance: number | null;
}

export interface MinecraftEngageEntityRequest {
  /** Single caller-selected target; mutually exclusive with `targets`. */
  readonly entityId?: number;
  readonly delegationId: string;
  readonly expectedName?: string;
  readonly tool?: {
    readonly item: string;
    readonly inventorySlot?: number;
  };
  readonly maxSwings?: number;
  readonly maxDurationMs?: number;
  readonly minHealth?: number;
  readonly useOffHandShield?: boolean;
  /** Ordered caller-selected targets; mutually exclusive with `entityId`. */
  readonly targets?: readonly MinecraftEngageTargetSpec[];
  /** Multi-target only: continue (default `skip`) or stop when a target is unavailable. */
  readonly onTargetUnavailable?: MinecraftEngageUnavailablePolicy;
  readonly signal?: AbortSignal;
}

export interface MinecraftShootEntityRequest {
  readonly delegationId: string;
  readonly entityId: number;
  readonly expectedName?: string;
  readonly weapon: { readonly item: string; readonly inventorySlot?: number };
  readonly maxShots?: number;
  readonly maxDurationMs?: number;
  readonly chargeMs?: number;
  readonly minHealth?: number;
  readonly requireLineOfSight?: boolean;
  readonly signal?: AbortSignal;
}

export interface MinecraftShootEntityResult extends MinecraftCapabilityResultBase {
  readonly entityId: number;
  readonly shotsFired: number;
  /** Observed net ammo depletion, including arrows transferred into a crossbow. */
  readonly ammoConsumed: number | null;
  readonly targetRemoved: boolean;
  readonly finalDistance: number | null;
  readonly finalHealth: number | null;
}

export interface MinecraftEngageEntityResult extends MinecraftCapabilityResultBase {
  readonly entityId: number;
  readonly expectedName: string | null;
  readonly swings: number;
  readonly hitsConfirmed: number;
  readonly targetRemoved: boolean;
  readonly finalDistance: number | null;
  readonly finalHealth: number | null;
  readonly heldItem?: string | null;
  readonly shieldRaises?: number;
  readonly shieldWearDelta?: number;
  /** Present only for multi-target `targets` requests; omitted for single `entityId`. */
  readonly targetResults?: readonly MinecraftEngageTargetOutcome[];
}

/* --------------------------------------------------------------- build batch */

type MinecraftBuildBatchEdit =
  | {
      readonly kind: "place";
      readonly item: string;
      readonly inventorySlot?: number;
      readonly support?: MinecraftBlockPosition;
      readonly face?: "up" | "down" | "north" | "south" | "east" | "west";
      readonly expectedPlacedBlock?: string;
      readonly sneak?: boolean;
    }
  | {
      readonly kind: "mine";
      readonly expectedBlock?: string;
      readonly tool?: {
        readonly item: string;
        readonly inventorySlot?: number;
      };
    }
  | {
      readonly kind: "use_item";
      readonly item: string;
      readonly inventorySlot?: number;
      readonly expectedBlock?: string;
      readonly face?: "up" | "down" | "north" | "south" | "east" | "west";
    };

export type MinecraftBuildBatchStep = MinecraftBuildBatchEdit & {
  readonly position: MinecraftBlockPosition;
};

export type MinecraftBuildBatchStepInput = MinecraftBuildBatchEdit & (
  | { readonly position: MinecraftBlockPosition; readonly positions?: never }
  | { readonly position?: never; readonly positions: readonly MinecraftBlockPosition[] }
);

export interface MinecraftBuildBatchRepositionPolicy {
  /** Caller-authorized maximum number of bounded vantage walks (integer 1..8). Omitting reposition disables all walking. */
  readonly maxMoves: number;
  /** Optional caller-supplied safe standing cells (1..8) preferred before searching local walkable stances. */
  readonly vantages?: readonly MinecraftBlockPosition[];
  /** Maximum distance per bounded walk in blocks (integer 1..16, default 12). */
  readonly maxMoveDistance?: number;
}

export interface MinecraftBuildBatchRequest {
  /** Caller-selected steps that expand to 1..48 edits, executed in order with no item substitution or unauthorized terrain edits. */
  readonly steps: readonly MinecraftBuildBatchStepInput[];
  readonly maxDurationMs?: number;
  /** Optional caller-authorized bounded vantage repositioning. Omitted = strictly stationary from current stance. */
  readonly reposition?: MinecraftBuildBatchRepositionPolicy;
  /** Optional distance in [2, 16] blocks; stops cleanly with observed_hostile when an unobstructed hostile approaches. */
  readonly stopOnHostileDistance?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftBuildBatchStepOutcome {
  readonly index: number;
  readonly kind: MinecraftBuildBatchStep["kind"];
  readonly position: MinecraftBlockPosition;
  readonly status: "completed" | "failed" | "blocked" | "rejected" | "cancelled" | "unknown";
  readonly alreadySatisfied: boolean;
  readonly stopReason: string | null;
  readonly observedBlock: string | null;
}

export interface MinecraftBuildBatchResult extends MinecraftCapabilityResultBase {
  readonly requestedSteps: number;
  readonly completedCount: number;
  readonly failedIndex: number | null;
  readonly movesUsed?: number;
  readonly stepOutcomes: readonly MinecraftBuildBatchStepOutcome[];
}

/* --------------------------------------------------------------- capability */

export interface MinecraftPlayerEquipment {
  readonly state: "unknown" | "empty" | "equipped";
  readonly name?: string;
  readonly count?: number;
  readonly durabilityRemaining?: number;
  readonly maxDurability?: number;
}

export const OBSERVED_ENTITY_TYPES = ["all", "hostile", "passive", "player", "item", "other"] as const;

export interface MinecraftObserveEntitiesRequest {
  readonly filterType?: typeof OBSERVED_ENTITY_TYPES[number];
  readonly nameContains?: string;
  readonly maxDistance?: number;
  readonly limit?: number;
}

export interface MinecraftObserveEntitiesResult extends MinecraftCapabilityResultBase {
  readonly playerPosition: MinecraftCapabilityVec3 | null;
  readonly dimension: string | null;
  readonly totalObserved: number | null;
  readonly truncated: boolean | null;
  readonly entities: readonly {
    readonly entityId: number;
    readonly name: string;
    readonly type: Exclude<typeof OBSERVED_ENTITY_TYPES[number], "all">;
    readonly position: MinecraftCapabilityVec3;
    readonly distance: number;
    readonly itemName?: string;
    readonly barrier?: MinecraftEntityPathBarrier;
    readonly baby?: boolean;
    readonly offHandItem?: string;
    readonly mainHandItem?: string;
  }[];
}

export interface MinecraftPlayerStatusResult extends MinecraftCapabilityResultBase {
  readonly blocking?: boolean | null;
  readonly floating?: boolean | null;
  readonly online: boolean | null;
  readonly position: MinecraftCapabilityVec3 | null;
  readonly dimension: string | null;
  readonly biome?: string | null;
  readonly health: number | null;
  readonly maxHealth: number | null;
  readonly food: number | null;
  readonly saturation: number | null;
  readonly oxygen: number | null;
  readonly emptyInventorySlots: number | null;
  readonly carriedEdibleItems: readonly MinecraftCarriedEdibleItem[] | null;
  readonly carriedFoodTotals?: MinecraftCarriedFoodTotals | null;
  readonly mainHand: MinecraftPlayerEquipment;
  readonly offHand: MinecraftPlayerEquipment;
  readonly armor: Readonly<Record<"head" | "torso" | "legs" | "feet", MinecraftPlayerEquipment>>;
}

export interface MinecraftCapabilities {
  readonly observeEntities: (request?: MinecraftObserveEntitiesRequest) => MinecraftObserveEntitiesResult;
  readonly playerStatus: () => MinecraftPlayerStatusResult;
  readonly approach: (request: MinecraftApproachRequest) => Promise<MinecraftApproachResult>;
  /** Enforces the entity target's current-view crosshair evidence. */
  readonly approachVisible: (
    request: MinecraftApproachRequest
  ) => Promise<MinecraftApproachResult>;
  readonly descend: (request: MinecraftDescendRequest) => Promise<MinecraftDescendResult>;
  readonly retreat: (request: MinecraftRetreatRequest) => Promise<MinecraftRetreatResult>;
  readonly swim: (request: MinecraftSwimRequest) => Promise<MinecraftSwimResult>;
  readonly placeVehicle: (request: MinecraftPlaceVehicleRequest) => Promise<MinecraftPlaceVehicleResult>;
  readonly mountVehicle: (request: MinecraftMountVehicleRequest) => Promise<MinecraftVehicleResult>;
  readonly driveVehicle: (request: MinecraftDriveVehicleRequest) => Promise<MinecraftDriveVehicleResult>;
  readonly dismountVehicle: (
    request?: MinecraftDismountVehicleRequest
  ) => Promise<MinecraftDismountVehicleResult>;
  readonly glide: (request: MinecraftGlideRequest) => Promise<MinecraftGlideResult>;
  readonly observePortal: (positions: readonly MinecraftBlockPosition[]) => MinecraftPortalFactsResult;
  readonly activatePortal: (
    request: MinecraftActivatePortalRequest
  ) => Promise<MinecraftActivatePortalResult>;
  readonly traversePortal: (
    request: MinecraftTraversePortalRequest
  ) => Promise<MinecraftTraversePortalResult>;
  readonly excavate: (request: MinecraftExcavateRequest) => Promise<MinecraftExcavateResult>;
  readonly pillar: (request: MinecraftPillarRequest) => Promise<MinecraftPillarResult>;
  readonly gather: (request: MinecraftGatherRequest) => Promise<MinecraftGatherResult>;
  readonly plant: (request: MinecraftPlantRequest) => Promise<MinecraftPlantResult>;
  readonly placeBlock: (request: MinecraftPlaceBlockRequest) => Promise<MinecraftPlaceBlockResult>;
  readonly placeTorch: (request: MinecraftPlaceTorchRequest) => Promise<MinecraftPlaceTorchResult>;
  readonly toolRequirement: (
    request: MinecraftToolRequirementRequest
  ) => MinecraftToolRequirementResult;
  readonly holdItem: (request: MinecraftHoldItemRequest) => Promise<MinecraftHoldItemResult>;
  readonly fishOnce: (request: MinecraftFishOnceRequest) => Promise<MinecraftFishOnceResult>;
  readonly readDropFacts: (request?: MinecraftReadDropsRequest) => MinecraftDropFactsResult;
  readonly pickup: (request: MinecraftPickupRequest) => Promise<MinecraftPickupResult>;
  readonly readSupplyFacts: (request: {
    readonly needs: readonly { readonly item: string; readonly count: number }[];
  }) => MinecraftSupplyFactsResult;
  readonly readVehicleFacts: () => MinecraftVehicleResult;
  readonly findItem: (request: MinecraftFindItemRequest) => Promise<MinecraftFindItemResult>;
  readonly querySpatial: (
    request: MinecraftSpatialQueryRequest
  ) => Promise<MinecraftSpatialQueryResult>;
  readonly markPlace: (
    request: MinecraftSpatialMarkPlaceRequest
  ) => Promise<MinecraftSpatialMarkPlaceResult>;
  readonly inspectBox: (
    request: MinecraftInspectBoxRequest
  ) => MinecraftInspectBoxResult;
  readonly engageEntity: (
    request: MinecraftEngageEntityRequest
  ) => Promise<MinecraftEngageEntityResult>;
  readonly shootEntity: (request: MinecraftShootEntityRequest) => Promise<MinecraftShootEntityResult>;
  readonly applyBuildBatch: (
    request: MinecraftBuildBatchRequest
  ) => Promise<MinecraftBuildBatchResult>;
}

export type {
  MinecraftBlockReadResult,
  MinecraftObservationSnapshot,
  MinecraftTravelArrival,
  MinecraftTravelResult,
};
