/**
 * B09 navigation seam exposed by the B08 spatial owner.
 *
 * The owner runs bounded route search, transition verification and frontier
 * probing over its single `VoxelMap`, prepares limited Sections through its own
 * `WorkingSetManager`, releases every lease, and returns detached immutable
 * DTOs. No live Section, typed array, `VoxelMap` or `WorkingSetManager` leaves
 * the owner.
 *
 * These are Adapter-private contracts between the spatial owner and the
 * navigation core. They are not the L5.4 `SpatialFactsPort` and they do not
 * authorize movement.
 */

import type {
  BodyContext,
  CollisionShapeProvider,
  LandRules,
} from "@ludensagent/minecraft-3d-memory";

import type { MinecraftActionResult } from "../actions/types.ts";
import type { MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import type {
  MinecraftSpatialDiagnostics,
  MinecraftSpatialIngestReport,
} from "./types.ts";

export interface MinecraftRouteVec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type MinecraftRouteMovementKind = "walk" | "step" | "drop" | "jump" | "ladder";

export type MinecraftRouteSearchStatus =
  | "FOUND"
  | "NO_PATH_IN_MEMORY"
  | "INSUFFICIENT_EVIDENCE"
  | "UNSUPPORTED"
  | "BUDGET_EXHAUSTED"
  | "CANCELLED"
  | "INVALIDATED";

export type MinecraftRouteTransitionStatus =
  | "OPEN"
  | "BLOCKED"
  | "UNKNOWN"
  | "STALE"
  | "UNSUPPORTED"
  | "INCOMPLETE";

export type MinecraftRouteBoundaryStatus =
  | "BLOCKED"
  | "UNKNOWN"
  | "STALE"
  | "UNSUPPORTED"
  | "INCOMPLETE";

export interface MinecraftRouteArrival {
  readonly kind: "exact" | "near";
  /** Required for `near`; never used for `exact`. */
  readonly radius?: number;
  /**
   * `cell` measures Euclidean distance after flooring each coordinate;
   * `continuous` uses the exact points. Defaults to `continuous`.
   */
  readonly coordinates?: "continuous" | "cell";
}

export interface MinecraftRouteCorridor {
  readonly origin: MinecraftRouteVec3;
  readonly bearing: { readonly x: number; readonly z: number };
  readonly maxLateral: number;
  /** Optional minimum signed distance along `bearing` from `origin`. */
  readonly minAlong?: number;
  /** Optional maximum signed distance along `bearing` from `origin`. */
  readonly maxAlong?: number;
}

export interface MinecraftRouteSectionRef {
  readonly cx: number;
  readonly cz: number;
  readonly sy: number;
}

export interface MinecraftRouteSectionKey extends MinecraftRouteSectionRef {
  readonly dim: string;
}

export interface MinecraftRouteHazard {
  readonly kind: string;
  readonly pos: MinecraftRouteVec3;
  readonly basis: "observed" | "derived";
  readonly detail: string;
}

export interface MinecraftRouteTransition {
  readonly kind: MinecraftRouteMovementKind;
  readonly from: MinecraftRouteVec3;
  readonly to: MinecraftRouteVec3;
  readonly cost: number;
  readonly hazards: readonly MinecraftRouteHazard[];
}

export interface MinecraftRouteBoundary {
  readonly from: MinecraftRouteVec3;
  readonly to: MinecraftRouteVec3;
  readonly status: MinecraftRouteBoundaryStatus;
  readonly reason: string;
  readonly supportColumn?:
    | { readonly minY: number; readonly maxY: number }
    | undefined;
  /** Specific cells that caused a freshness or coverage gate to reject this edge. */
  readonly evidenceCells?: readonly MinecraftRouteVec3[] | undefined;
}

export interface MinecraftRoutePrefix {
  readonly endpoint: MinecraftRouteVec3;
  readonly points: readonly MinecraftRouteVec3[];
  readonly transitions: readonly MinecraftRouteTransition[];
  readonly distanceToTarget: number;
  readonly atTarget: boolean;
  readonly atStart: boolean;
  readonly knownBlockerAhead?: MinecraftRouteBoundary | undefined;
}

export interface MinecraftRouteSearchStats {
  readonly nodesReached: number;
  readonly nodesExpanded: number;
  readonly edgesEvaluated: number;
  readonly surfaceReads: number;
  readonly sectionsRead: number;
  readonly staleReads: number;
  readonly corridorSkipped: number;
  readonly boundariesTruncated: boolean;
  readonly durationMs: number;
  readonly yieldCount: number;
  readonly maxSyncSliceMs: number;
}

/** Bounded residency work performed by the seam. Leases are already released. */
export interface MinecraftRoutePreparation {
  readonly requested: number;
  readonly prepared: number;
  readonly alreadyResident: number;
  readonly noRecord: number;
  readonly notReady: number;
  readonly evicted: number;
  readonly failed: boolean;
  readonly capacity: string | null;
}

export interface MinecraftRouteSearchBudget {
  readonly maxNodes?: number;
  readonly maxEdges?: number;
  readonly maxSurfaceReads?: number;
  readonly maxSections?: number;
  readonly maxRoutePoints?: number;
  readonly maxBoundaries?: number;
  readonly maxSearchMs?: number;
  readonly deadlineMs?: number;
  /** Sections the owner may load to retry once after a residency gap. */
  readonly maxPrepareSections?: number;
}

export interface MinecraftRouteGeometryLimits {
  /** Maximum horizontal jump distance in blocks matching the active jump model. */
  readonly maxJumpDistance?: number;
}

export interface MinecraftRouteTransitionAvoidance {
  readonly fromCell: MinecraftRouteVec3;
  readonly toCell: MinecraftRouteVec3;
  readonly kind?: MinecraftRouteMovementKind;
}

export interface MinecraftRouteSearchRequest {
  readonly dim: string;
  /** Continuous feet target understood by the backend search. */
  readonly target: MinecraftRouteVec3;
  readonly body: BodyContext;
  readonly rules: LandRules;
  readonly arrival?: MinecraftRouteArrival;
  /** When true, may prepend a verified sub-cell centering walk and snap obstructed near targets within arrival bounds. */
  readonly calibrate?: boolean;
  readonly goalMetric?: "3d" | "horizontal";
  readonly evidenceMode?: "current" | "remembered";
  readonly allowed?: readonly MinecraftRouteMovementKind[];
  /** Exclude up to 128 directed cell transitions, optionally for a single movement kind. */
  readonly avoidTransitions?: readonly MinecraftRouteTransitionAvoidance[];
  /** Minimum permitted destination feet Y for each route edge. */
  readonly minY?: number;
  /** Maximum permitted destination feet Y for each route edge. */
  readonly maxY?: number;
  readonly corridor?: MinecraftRouteCorridor;
  /**
   * A* heuristic weight in [1, 4]. Defaults to 1.75 beyond 48 horizontal blocks
   * without a corridor, or 1 otherwise.
   */
  readonly heuristicWeight?: number;
  readonly geometryLimits?: MinecraftRouteGeometryLimits;
  readonly budget?: MinecraftRouteSearchBudget;
  readonly signal?: AbortSignal;
  /** Evaluation clock; must return values comparable to observation times. */
  readonly clock?: () => number;
}

export interface MinecraftRouteSearchResult {
  readonly status: MinecraftRouteSearchStatus;
  readonly assurance: "geometry_only" | "historical_geometry";
  readonly evidenceMode: "current" | "remembered";
  readonly executable: false;
  readonly needsRevalidation: true;
  readonly from: MinecraftRouteVec3;
  readonly target: MinecraftRouteVec3;
  readonly arrival: MinecraftRouteArrival;
  readonly goalMetric: "3d" | "horizontal";
  readonly points: readonly MinecraftRouteVec3[];
  readonly transitions: readonly MinecraftRouteTransition[];
  readonly cost: number;
  readonly boundaries: readonly MinecraftRouteBoundary[];
  readonly prefix: MinecraftRoutePrefix | null;
  readonly corridorLimited: boolean;
  readonly unavailableSections: readonly MinecraftRouteSectionKey[];
  readonly reason: string;
  readonly budget: string | null;
  readonly evaluatedAt: number;
  readonly stats: MinecraftRouteSearchStats;
  /** Residency work performed for one bounded retry; null when none was needed. */
  readonly preparation: MinecraftRoutePreparation | null;
  readonly searches: number;
  /** Lowest-Y reachable point expanded during this search (below start Y), if any. */
  readonly deepestReachable?: MinecraftRouteVec3 | null;
  /** Elevation-policy edge rejections recorded during search, preserved even when unobserved boundaries also remain. */
  readonly elevationRejected?: {
    readonly descent: boolean;
    readonly ascent: boolean;
  };
}

export interface MinecraftRouteTransitionRequest {
  readonly dim: string;
  readonly kind: MinecraftRouteMovementKind;
  readonly from: MinecraftRouteVec3;
  readonly to: MinecraftRouteVec3;
  /** Execution only: actual unit start inside the planned column. */
  readonly plannedFrom?: MinecraftRouteVec3;
  readonly body: BodyContext;
  readonly rules: LandRules;
  readonly maxPrepareSections?: number;
  readonly signal?: AbortSignal;
  readonly clock?: () => number;
}

export interface MinecraftRouteTransitionReason {
  readonly kind: string;
  readonly detail: string;
  readonly cells: readonly MinecraftRouteVec3[];
}

export interface MinecraftRouteDependency {
  readonly section: MinecraftRouteSectionKey;
  readonly revision: number;
  readonly residency: string;
  readonly generation: number;
  readonly validUntil: number;
}

export interface MinecraftRouteTransitionVerdict {
  readonly status: MinecraftRouteTransitionStatus;
  readonly assurance: "geometry_only";
  readonly executable: false;
  readonly kind: MinecraftRouteMovementKind;
  readonly from: MinecraftRouteVec3;
  readonly to: MinecraftRouteVec3;
  readonly reasons: readonly MinecraftRouteTransitionReason[];
  readonly hazards: readonly MinecraftRouteHazard[];
  readonly dependencies: readonly MinecraftRouteDependency[];
  readonly validUntil: number;
  readonly evaluatedAt: number;
  readonly preparation: MinecraftRoutePreparation | null;
}

export interface MinecraftRouteFrontierRequest {
  readonly dim: string;
  readonly origin: MinecraftRouteVec3;
  readonly bearing: { readonly x: number; readonly z: number };
  readonly maxLateral: number;
  /** Maximum signed distance along the frozen bearing. */
  readonly maxAlong: number;
  /** Foot-height reference fixed at delegation start. */
  readonly anchorY: number;
  /** Current measured feet position, used for lateral ordering. */
  readonly from: MinecraftRouteVec3;
  readonly shapeProvider: CollisionShapeProvider;
  readonly maxColumns?: number;
  readonly maxCells?: number;
  readonly maxPrepareSections?: number;
  readonly signal?: AbortSignal;
  readonly clock?: () => number;
}

export interface MinecraftRouteFrontierCandidate {
  readonly feet: MinecraftRouteVec3;
  readonly cell: MinecraftRouteVec3;
  readonly along: number;
  readonly lateral: number;
  readonly unknownNeighbors: number;
}

export interface MinecraftRouteFrontierScan {
  readonly columns: number;
  readonly cells: number;
  readonly knownBlocked: number;
  readonly unknown: number;
  readonly stale: number;
  readonly unsupported: number;
  readonly notResident: number;
}

export interface MinecraftRouteFrontierResult {
  readonly frontier: MinecraftRouteFrontierCandidate | null;
  readonly scan: MinecraftRouteFrontierScan;
  readonly truncated: boolean;
  readonly reason: string;
  readonly preparation: MinecraftRoutePreparation | null;
}

/** A thinned relay sequence over measured corridor buckets. */
export interface MinecraftCorridorRelayPlan {
  readonly waypoints: readonly MinecraftRouteVec3[];
  /** Full directed path of 2×2×2 bucket keys, in traversal order. */
  readonly bucketKeys: readonly string[];
  readonly totalHops: number;
  readonly source: "corridor_lattice";
}

/** A traversed vertical shaft/corridor entrance, read-only fact. */
export interface MinecraftCorridorEntryFact {
  readonly entry: MinecraftRouteVec3;
  /** Lowest-Y measured anchor in the connected vertical corridor component. */
  readonly bottom?: MinecraftRouteVec3;
  readonly distance: number;
  readonly minY: number;
  readonly maxY: number;
  readonly hits: number;
}

/** A nearest traversed corridor point, read-only fact. */
export interface MinecraftCorridorProximityFact {
  readonly nearestPoint: MinecraftRouteVec3;
  readonly distance: number;
  readonly connectedFromReference: boolean | "unknown";
}

export type MinecraftCorridorBlockedReason =
  | "blocked_geometry"
  | "door_closed"
  | "budget_exhausted";

/**
 * The minimal owner surface the navigation core consumes. `MinecraftSpatialMemory`
 * satisfies it structurally; tests can supply a controlled seam without a
 * second spatial model.
 */
export interface MinecraftNavigationSpatialPort {
  readonly searchRouteCandidate: (
    request: MinecraftRouteSearchRequest
  ) => Promise<MinecraftRouteSearchResult>;
  readonly resolveShaftWaypoints?: (request: {
    readonly dim: string;
    readonly from: MinecraftRouteVec3;
    readonly to: MinecraftRouteVec3;
    readonly maxVerticalStep?: number;
    readonly collarDescentStep?: number;
  }) => readonly MinecraftRouteVec3[];
  readonly verifyRouteTransition: (
    request: MinecraftRouteTransitionRequest
  ) => Promise<MinecraftRouteTransitionVerdict>;
  readonly probeRouteFrontier: (
    request: MinecraftRouteFrontierRequest
  ) => Promise<MinecraftRouteFrontierResult>;
  /** Bounded section preparation used to warm corridor relay waypoints before validation. */
  readonly prepareRouteSections?: (
    sections: readonly MinecraftRouteSectionKey[],
    signal?: AbortSignal
  ) => Promise<MinecraftRoutePreparation>;
  /** Read-only check whether a chunk has any persisted/resident spatial observations. */
  readonly hasObservedChunk?: (dim: string, cx: number, cz: number) => boolean;
  /** Records one measured stance cell; never called with a route coordinate. */
  readonly recordMeasuredStance: (
    position: MinecraftRouteVec3,
    dim: string
  ) => { readonly recorded: boolean; readonly reason: string | null };
  /**
   * Resolves a measured corridor relay sequence between two positions. Returns
   * `null` when either end cannot snap to a traversed bucket or no directed
   * path exists. This is a routing hint, never an executable route.
   */
  readonly resolveCorridorRelays?: (request: {
    readonly dim: string;
    readonly from: MinecraftRouteVec3;
    readonly to: MinecraftRouteVec3;
    readonly maxSpacingMeters?: number;
    readonly maxHops?: number;
    readonly allowFluid?: boolean;
  }) => MinecraftCorridorRelayPlan | null;
  /** Reports a locally failed directed corridor segment for self-healing. */
  readonly reportCorridorSegmentBlocked?: (request: {
    readonly dim: string;
    readonly fromBucketKey: string;
    readonly toBucketKey: string;
    readonly reason: MinecraftCorridorBlockedReason;
  }) => void;
  /**
   * Records one measured grounded walking transition. Callers gate on live
   * online state, grounded support and non-edit-assist execution.
   */
  readonly recordCorridorTransition?: (input: {
    readonly dim: string;
    readonly position: MinecraftRouteVec3;
    readonly observedAt: number;
    readonly operationId?: string;
    readonly isDoorway?: boolean;
    readonly bidirectional?: boolean;
    readonly maxGapMs?: number;
  }) => void;
  /** Read-only traversed vertical shaft/corridor entries. */
  readonly queryCorridorEntries?: (request: {
    readonly dim: string;
    readonly reference: MinecraftRouteVec3;
    readonly minVerticalSpan?: number;
    readonly limit?: number;
  }) => readonly MinecraftCorridorEntryFact[];
  /** Read-only nearest traversed corridor point. */
  readonly queryNearestCorridor?: (request: {
    readonly dim: string;
    readonly target: MinecraftRouteVec3;
    readonly reference?: MinecraftRouteVec3;
    readonly maxRadius?: number;
  }) => MinecraftCorridorProximityFact | null;
  readonly readDiagnostics: () => MinecraftSpatialDiagnostics;
  readonly ingestSnapshot: (
    snapshot: MinecraftObservationSnapshot
  ) => Promise<MinecraftSpatialIngestReport>;
  readonly ingestActionResult?: (
    result: MinecraftActionResult
  ) => Promise<MinecraftSpatialIngestReport>;
}
