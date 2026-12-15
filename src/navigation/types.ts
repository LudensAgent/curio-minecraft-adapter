/**
 * B09 navigation contracts: frozen delegations, cumulative budgets, measured
 * segment receipts and task-specific results.
 *
 * A delegation is a continuous task identity; it is not an L4 `operationId`.
 * Every movement still goes through the B05 bounded action surface, and every
 * `ARRIVED`/`EXPLORED` decision is made from a measured post-movement stance.
 */

import type {
  MinecraftActionResult,
  MinecraftClimbSegmentActionRequest,
  MinecraftLookActionRequest,
  MinecraftMineCellActionRequest,
  MinecraftMoveStepActionRequest,
  MinecraftPillarStepActionRequest,
  MinecraftPlaceCellActionRequest,
  MinecraftPressKeysActionRequest,
  MinecraftWalkContinuationRequest,
} from "../actions/types.ts";
import type {
  MinecraftBlockPosition,
  MinecraftObservationSnapshot,
} from "../perception/snapshot.ts";
import type { MinecraftBlockReadResult } from "../perception/blocks.ts";
import type {
  MinecraftNavigationSpatialPort,
  MinecraftRouteSearchStatus,
} from "../spatial/navigation-types.ts";

export interface MinecraftNavigationVec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type MinecraftCompassDirection =
  | "N"
  | "NE"
  | "E"
  | "SE"
  | "S"
  | "SW"
  | "W"
  | "NW";

export type MinecraftNavigationMode = "walk" | "step" | "drop" | "jump" | "ladder";

export type MinecraftNavigationTaskKind = "travel" | "explore";

/** The narrow B05 surface navigation may call. */
export interface MinecraftNavigationActionExecutor {
  look(request: MinecraftLookActionRequest): Promise<MinecraftActionResult>;
  moveStep(request: MinecraftMoveStepActionRequest): Promise<MinecraftActionResult>;
  pressKeys(request: MinecraftPressKeysActionRequest): Promise<MinecraftActionResult>;
  /** Holds forward across a bounded same-height waypoint window. */
  walkWaypoints(
    request: MinecraftWalkContinuationRequest
  ): Promise<MinecraftActionResult>;
  /** Optional B05 climb primitive used only when `allowedModes` includes `"ladder"`. */
  climbSegment?(request: MinecraftClimbSegmentActionRequest): Promise<MinecraftActionResult>;
  /** Optional B05 mining primitive used only when caller authorizes `editAuthorization.dig`. */
  mineCell?(request: MinecraftMineCellActionRequest): Promise<MinecraftActionResult>;
  /** Optional B05 placement primitive used only when caller authorizes `editAuthorization.place`. */
  placeCell?(request: MinecraftPlaceCellActionRequest): Promise<MinecraftActionResult>;
  /** Optional B05 pillar-step primitive used only when caller authorizes `editAuthorization.place`. */
  pillarStep?(request: MinecraftPillarStepActionRequest): Promise<MinecraftActionResult>;
}

/** The narrow adapter surface navigation reads. */
export interface MinecraftNavigationBody {
  readonly actions: MinecraftNavigationActionExecutor;
  captureSnapshot(options?: {
    readonly radius?: number;
    readonly maxEntities?: number;
    /** Bounded navigation-local block sample around the body; default 0. */
    readonly navigationSampleRadius?: 0 | 1 | 2 | 3 | 4 | 5;
    /** Up to 16 exact cells sampled for navigation evidence (diagonal sweep or boundary re-read). */
    readonly sampleCells?: readonly MinecraftNavigationVec3[];
  }): MinecraftObservationSnapshot;
  readBlocks?(positions: readonly MinecraftBlockPosition[]): MinecraftBlockReadResult;
  readEnvironmentIdentity(): {
    readonly worldIdentity: string;
    readonly dimension: string;
    readonly sourceEpoch: number;
    readonly environmentRevision: string;
  };
}

export interface MinecraftNavigationBudget {
  readonly maxWallTimeMs?: number;
  readonly maxDistance?: number;
  readonly maxSegments?: number;
  readonly maxActions?: number;
  readonly maxSearchRuns?: number;
  readonly maxSearchNodes?: number;
  readonly maxSearchEdges?: number;
  readonly maxSurfaceReads?: number;
  readonly maxSections?: number;
  readonly maxVerifications?: number;
  readonly maxFrontierProbes?: number;
  readonly maxReplans?: number;
  readonly perSegmentTimeoutMs?: number;
}

export interface MinecraftNavigationLimits {
  readonly maxWallTimeMs: number;
  readonly maxDistance: number;
  readonly maxSegments: number;
  readonly maxActions: number;
  readonly maxSearchRuns: number;
  readonly maxSearchNodes: number;
  readonly maxSearchEdges: number;
  readonly maxSurfaceReads: number;
  readonly maxSections: number;
  readonly maxVerifications: number;
  readonly maxFrontierProbes: number;
  readonly maxReplans: number;
  readonly perSegmentTimeoutMs: number;
}

export interface MinecraftNavigationUsage {
  readonly wallTimeMs: number;
  readonly distance: number;
  readonly segments: number;
  readonly actions: number;
  readonly searchRuns: number;
  readonly searchNodes: number;
  readonly searchEdges: number;
  /** Search and boundary-observation block reads. */
  readonly surfaceReads: number;
  readonly sectionsPrepared: number;
  readonly verifications: number;
  /** Frontier evidence attempts: boundary re-reads plus fallback probes. */
  readonly frontierProbes: number;
  readonly replans: number;
}

export interface MinecraftNavigationBudgetReport {
  readonly limits: MinecraftNavigationLimits;
  readonly used: MinecraftNavigationUsage;
  readonly remaining: {
    readonly wallTimeMs: number;
    readonly distance: number;
    readonly segments: number;
    readonly actions: number;
    readonly searchRuns: number;
    readonly verifications: number;
    readonly frontierProbes: number;
  };
}

export interface MinecraftNavigationScope {
  readonly worldIdentity: string;
  readonly worldGeneration: string;
  readonly backendWorldId: string;
  readonly spatialSessionId: string;
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
}

export interface MinecraftTravelTarget {
  readonly kind: "feet" | "cell" | "reach-block";
  readonly position: MinecraftNavigationVec3;
  /** For `reach-block`: the block identity the caller expects at the cell. */
  readonly expectedBlock?: string;
}

export type MinecraftTravelArrival =
  | { readonly kind: "exact"; readonly allowFrontier?: boolean }
  | {
      readonly kind: "near";
      readonly allowFrontier?: boolean;
      readonly radius: number;
      readonly metric?: "horizontal" | "3d";
      /** Arrival distance uses floored cell coordinates (source semantics). */
    }
  | {
      readonly kind: "reach-block";
      readonly allowFrontier?: boolean;
      readonly radius?: number;
    };

export interface MinecraftNavigationTargetSource {
  /** `caller`, `landmark-ref`, `remembered-map` or another trusted label. */
  readonly kind: string;
  readonly ref?: string;
  readonly revision?: string;
}

export interface MinecraftNavigationContinuationRequest {
  readonly delegationId: string;
  /** Only budget fields may be extended; intent fields are frozen. */
  readonly extendBudget?: MinecraftNavigationBudget;
}

export interface MinecraftNavigationEditAuthorization {
  /** Explicitly authorize bounded obstacle digging along blocked navigation steps. */
  readonly dig?: boolean;
  /** Explicitly authorize bounded floor placement along blocked steps. */
  readonly place?: boolean;
  /** Place only this item beneath a step whose sole obstruction is missing footing. */
  readonly placeItem?: string;
  /** Hard cap on block edits (1..24); required when `dig` or `place` is true. */
  readonly maxEdits?: number;
  /** Allowed bridge materials. Required for placement unless an exact placeItem is supplied. */
  readonly bridgeItems?: readonly string[];
  /** Optional explicit tool for digging; navigation never auto-selects a tool. */
  readonly tool?: { readonly item: string; readonly inventorySlot?: number };
  /** Default true: refuse digging adjacent to observed fluids or protected blocks. */
  readonly avoidHazards?: boolean;
}

export interface MinecraftNavigationProgressUpdate {
  readonly stage: "near_end";
  readonly fraction: number;
  readonly remainingDistance: number;
  readonly travelledDistance: number;
  readonly position: MinecraftNavigationVec3;
  readonly summary: string;
}

export interface MinecraftTravelRequest {
  readonly delegationId: string;
  readonly target: MinecraftTravelTarget;
  readonly arrival?: MinecraftTravelArrival;
  readonly allowedModes?: readonly MinecraftNavigationMode[];
  readonly targetSource?: MinecraftNavigationTargetSource;
  readonly budget?: MinecraftNavigationBudget;
  readonly signal?: AbortSignal;
  readonly continuation?: MinecraftNavigationContinuationRequest;
  readonly editAuthorization?: MinecraftNavigationEditAuthorization;
  /** Optional distance in [2, 16] blocks to stop cleanly when an unobstructed hostile approaches. */
  readonly stopOnHostileDistance?: number;
  /** Optional milestone progress callback (e.g. near_end) for thinking-while-moving. */
  readonly onProgress?: (progress: MinecraftNavigationProgressUpdate) => void;
}

export type MinecraftExploreStop =
  | { readonly kind: "distance" }
  | {
      /** Only current-view entity identity can satisfy this predicate. */
      readonly kind: "until-visible";
      readonly target: string;
      readonly maxDistance?: number;
    };

export interface MinecraftExploreRequest {
  readonly delegationId: string;
  /** Required; navigation never selects an exploration direction. */
  readonly direction: MinecraftCompassDirection;
  /** Maximum signed distance along the frozen bearing. */
  readonly distance: number;
  /** Frozen origin; when absent it is the measured start feet position. */
  readonly origin?: MinecraftNavigationVec3;
  readonly maxLateral: number;
  /**
   * Maximum net descent below the frozen foot Y in [0, 128]. Defaults to 8
   * when descend is false or omitted. Mutually exclusive with descend: true.
   */
  readonly maxDescent?: number;
  /**
   * True removes the descent cap and reports maxDescent: null. False or
   * omitted uses maxDescent ?? 8.
   */
  readonly descend?: boolean;
  /**
   * Maximum net ascent above the frozen foot Y in [0, 128]. Omit for
   * unrestricted ascent, reported as maxAscent: null.
   */
  readonly maxAscent?: number;
  readonly stop?: MinecraftExploreStop;
  readonly allowedModes?: readonly MinecraftNavigationMode[];
  readonly unknownFrontierPolicy?: "probe" | "stop";
  readonly budget?: MinecraftNavigationBudget;
  readonly signal?: AbortSignal;
  readonly continuation?: MinecraftNavigationContinuationRequest;
  readonly editAuthorization?: MinecraftNavigationEditAuthorization;
  /** Optional distance in [2, 16] blocks to stop cleanly when an unobstructed hostile approaches. */
  readonly stopOnHostileDistance?: number;
  /** Optional milestone progress callback (e.g. near_end) for thinking-while-moving. */
  readonly onProgress?: (progress: MinecraftNavigationProgressUpdate) => void;
}

export type MinecraftTravelStatus =
  | "ARRIVED"
  | "PARTIAL"
  | "NO_PATH"
  | "BLOCKED"
  | "CANCELLED"
  | "TIMEOUT"
  | "BUDGET_EXHAUSTED"
  | "INSUFFICIENT_EVIDENCE"
  | "UNAVAILABLE"
  | "BUSY"
  | "FAILED";

export type MinecraftExploreStatus =
  | "EXPLORED"
  | "STOPPED"
  | "BLOCKED"
  | "CANCELLED"
  | "TIMEOUT"
  | "BUDGET_EXHAUSTED"
  | "INSUFFICIENT_EVIDENCE"
  | "UNAVAILABLE"
  | "BUSY"
  | "FAILED";

export interface MinecraftNavigationMeasure {
  readonly captureId: string;
  readonly capturedAt: number;
  readonly onlineState: string;
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly feet: MinecraftNavigationVec3 | null;
  readonly eye: MinecraftNavigationVec3 | null;
  readonly onGround: boolean | null;
  readonly support: {
    readonly position: MinecraftNavigationVec3;
    readonly block: string | null;
  } | null;
}

export interface MinecraftNavigationSighting {
  readonly entityId: string;
  readonly name: string;
  readonly distance: number;
  readonly position: MinecraftNavigationVec3 | null;
  readonly captureId: string;
  readonly observedAt: number;
}

export interface MinecraftNavigationIngestSummary {
  readonly accepted: number;
  readonly changedCells: number;
  readonly insertedCells?: number;
  readonly changedSections: number;
  readonly gaps: number;
  readonly ok: boolean;
}

export interface MinecraftNavigationSegmentReceipt {
  readonly index: number;
  readonly kind: MinecraftNavigationMode;
  readonly from: MinecraftNavigationVec3;
  readonly expectedTo: MinecraftNavigationVec3;
  readonly measuredTo: MinecraftNavigationVec3 | null;
  readonly actionIds: readonly string[];
  readonly actionStatuses: readonly string[];
  readonly movedHorizontal: number | null;
  readonly deviation: number | null;
  readonly stopReason: string | null;
  readonly ingest: MinecraftNavigationIngestSummary | null;
}

export interface MinecraftNavigationContinuation {
  readonly eligible: boolean;
  readonly delegationId: string;
  readonly kind: MinecraftNavigationTaskKind;
  readonly scope: MinecraftNavigationScope;
  readonly limits: MinecraftNavigationLimits;
  readonly used: MinecraftNavigationUsage;
  /** Only budget fields may be extended on a continuation. */
  readonly extendable: readonly (keyof MinecraftNavigationBudget)[];
  readonly reason: string;
}

export interface MinecraftNavigationEvidence {
  readonly captureIds: readonly string[];
  readonly actionIds: readonly string[];
  /**
   * Empty in B09: segments run through the local B05 action surface. Durable
   * L4 operation binding is a composition concern recorded as an integration
   * gap in the migration ledger.
   */
  readonly operationIds: readonly string[];
  readonly spatialSearchRuns: readonly {
    readonly status: MinecraftRouteSearchStatus;
    readonly evaluatedAt: number;
    readonly unavailableSections: number;
  }[];
}

export interface MinecraftTravelProgressReport {
  readonly targetDistance: number | null;
  readonly remainingDistance: number | null;
  readonly travelledDistance: number;
  readonly verticalDelta: number;
  readonly lastConfirmedSegment: number;
}

export interface MinecraftTravelFrontier {
  readonly position: MinecraftNavigationVec3;
  readonly remainingDistance: number;
  readonly reason?: string;
}

/** Objective category of the primary obstacle that stopped a navigation delegation. */
export type MinecraftNavigationBlockerKind =
  | "solid_wall"
  | "protected_block"
  | "closed_door"
  | "cliff_or_void"
  | "water_barrier"
  | "invalid_target"
  | "hostile"
  | "budget_long_range";

/** Read-only entrance fact from measured corridor memory near a stopped stance. */
export interface MinecraftNavigationNearbyEntry {
  readonly position: MinecraftNavigationVec3;
  readonly distance?: number;
  readonly minY?: number;
  readonly maxY?: number;
  readonly hits?: number;
}

export interface MinecraftTravelResult {
  readonly arrivedAt?: "target" | "frontier";
  readonly nearestFrontier?: MinecraftTravelFrontier | null;
  readonly blockerKind?: MinecraftNavigationBlockerKind;
  readonly nearbyDoorway?: string;
  readonly nearestCorridorEntry?: MinecraftNavigationNearbyEntry;
  readonly nearestShaftEntry?: MinecraftNavigationVec3;
  readonly status: MinecraftTravelStatus;
  readonly stopReason: string;
  readonly delegationId: string;
  readonly taskKind: "travel";
  readonly originalTarget: MinecraftTravelTarget;
  readonly arrival: MinecraftTravelArrival;
  readonly targetSource: MinecraftNavigationTargetSource | null;
  readonly allowedModes: readonly MinecraftNavigationMode[];
  readonly scope: MinecraftNavigationScope | null;
  readonly start: MinecraftNavigationVec3 | null;
  readonly lastPosition: MinecraftNavigationVec3 | null;
  readonly lastMeasure: MinecraftNavigationMeasure | null;
  readonly progress: MinecraftTravelProgressReport;
  readonly budget: MinecraftNavigationBudgetReport;
  readonly trace: readonly MinecraftNavigationVec3[];
  readonly segments: readonly MinecraftNavigationSegmentReceipt[];
  readonly actions: readonly MinecraftActionResult[];
  readonly evidence: MinecraftNavigationEvidence;
  readonly continuation: MinecraftNavigationContinuation | null;
  readonly displacementUnknown: boolean;
  readonly diagnostics: readonly string[];
  readonly summary: string;
}

export interface MinecraftExploreProgressReport {
  readonly along: number;
  readonly lateral: number;
  readonly horizontalNet: number;
  readonly verticalDelta: number;
  readonly changedCells: number;
  readonly insertedCells?: number;
  readonly changedSections: number;
  /** Frontier evidence attempts: boundary re-reads plus fallback probes. */
  readonly frontierProbes: number;
}

export interface MinecraftExploreResult {
  readonly blockerKind?: MinecraftNavigationBlockerKind;
  readonly nearbyDoorway?: string;
  readonly nearestCorridorEntry?: MinecraftNavigationNearbyEntry;
  readonly nearestShaftEntry?: MinecraftNavigationVec3;
  readonly status: MinecraftExploreStatus;
  readonly stopReason: string;
  readonly delegationId: string;
  readonly taskKind: "explore";
  readonly direction: MinecraftCompassDirection;
  readonly bearing: { readonly x: number; readonly z: number };
  readonly origin: MinecraftNavigationVec3 | null;
  readonly distance: number;
  readonly maxLateral: number;
  readonly maxDescent: number | null;
  readonly maxAscent: number | null;
  readonly stop: MinecraftExploreStop;
  readonly allowedModes: readonly MinecraftNavigationMode[];
  readonly scope: MinecraftNavigationScope | null;
  readonly start: MinecraftNavigationVec3 | null;
  readonly lastPosition: MinecraftNavigationVec3 | null;
  readonly lastMeasure: MinecraftNavigationMeasure | null;
  readonly progress: MinecraftExploreProgressReport;
  readonly sighting: MinecraftNavigationSighting | null;
  readonly frontier: {
    readonly probes: number;
    readonly last: {
      readonly feet: MinecraftNavigationVec3;
      readonly along: number;
      readonly lateral: number;
      readonly unknownNeighbors: number;
    } | null;
    readonly boundaries: readonly string[];
  };
  readonly budget: MinecraftNavigationBudgetReport;
  readonly trace: readonly MinecraftNavigationVec3[];
  readonly segments: readonly MinecraftNavigationSegmentReceipt[];
  readonly actions: readonly MinecraftActionResult[];
  readonly evidence: MinecraftNavigationEvidence;
  readonly continuation: MinecraftNavigationContinuation | null;
  readonly displacementUnknown: boolean;
  readonly diagnostics: readonly string[];
  readonly summary: string;
}

export interface MinecraftUnknownActionRecovery {
  readonly actionId: string;
  readonly resolution: "confirmed_stopped" | "effect_confirmed" | "effect_absent";
  readonly detail?: string;
}

export interface MinecraftUnknownActionRecoveryResult {
  readonly cleared: boolean;
  readonly reason: string;
  readonly actionId: string | null;
}

export interface MinecraftNavigationDiagnostics {
  readonly active: boolean;
  readonly activeDelegationId: string | null;
  readonly unresolvedActionId: string | null;
  readonly retainedDelegations: number;
  readonly completedDelegations: number;
  readonly busyRejections: number;
  readonly cancelledDelegations: number;
  readonly recoveredUnknownActions: number;
}

export interface MinecraftNavigation {
  travelTo(request: MinecraftTravelRequest): Promise<MinecraftTravelResult>;
  exploreToward(request: MinecraftExploreRequest): Promise<MinecraftExploreResult>;
  /** Aborts the active delegation; a later call may start a new one. */
  cancel(reason?: string): void;
  /**
   * Clears the owner recovery gate only when composition/L4 explicitly
   * reconciles the exact action whose effect or stop was unconfirmed.
   */
  acknowledgeUnknownAction(
    recovery: MinecraftUnknownActionRecovery
  ): Promise<MinecraftUnknownActionRecoveryResult>;
  readDiagnostics(): MinecraftNavigationDiagnostics;
}

export interface MinecraftNavigationDependencies {
  readonly body: MinecraftNavigationBody;
  readonly spatial: MinecraftNavigationSpatialPort;
  /** Wall clock; tests use a fixed clock. */
  readonly now?: () => number;
  /** Bounded sleep that observes the delegation signal. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /**
   * When true, chain verified 1-block step-ups and 1-block step-downs inside
   * continuous `walkWaypoints` windows instead of stopping per elevation change.
   * Live Mineflayer sessions enable this; default false keeps strict flat-only
   * behavior for mock test bodies.
   */
  readonly continuousElevation?: boolean;
  /**
   * When true (alongside `reconcileUnknownAction`), run owner-verified
   * reconciliation automatically before rejecting a new navigation delegation
   * with `unknown_recovery_required`. Live Mineflayer sessions enable this;
   * default false keeps explicit `acknowledgeUnknownAction` tests unchanged.
   */
  readonly autoReconcileUnknown?: boolean;
  /**
   * Trusted composition/L4 reconciliation for an unresolved action. The
   * navigation owner cannot clear its recovery gate from a caller assertion.
   */
  readonly reconcileUnknownAction?: (request: {
    readonly actionId: string;
    readonly reason: "unknown_status" | "release_unconfirmed" | "effects_unknown";
  }) => Promise<{
    readonly actionId: string;
    readonly resolution: "confirmed_stopped" | "effect_confirmed" | "effect_absent";
    readonly detail?: string;
  } | null>;
}

export type { MinecraftObservationSnapshot };
