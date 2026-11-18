/**
 * B09 Navigation Coordinator.
 *
 * One owner-scoped coordinator serves `travel_to` and `explore_toward`. Both
 * share the frozen scope, cumulative budget, bounded route search, live-edge
 * verification, one B05 segment at a time, measured post-movement state,
 * spatial ingestion, cancellation and continuation. The task predicates stay
 * distinct: travel requires a measured arrival predicate, explore requires a
 * measured distance/visibility/boundary stop and never picks a direction.
 *
 * The coordinator never digs, places, changes tools, selects a destination or
 * changes an exploration bearing. It returns the actual partial progress.
 */

import type { MinecraftActionResult } from "../actions/types.ts";
import type { MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import type {
  MinecraftRouteFrontierResult,
  MinecraftRouteSearchResult,
  MinecraftRouteSectionKey,
  MinecraftRouteTransitionVerdict,
} from "../spatial/navigation-types.ts";
import {
  DEFAULT_NAVIGATION_LIMITS,
  EMPTY_NAVIGATION_USAGE,
  addNavigationUsage,
  budgetReport,
  exhaustedField,
  extendNavigationLimits,
  resolveNavigationLimits,
} from "./budget.ts";
import {
  COMPASS_BEARINGS,
  arrivalDistance,
  cellTargetStance,
  compassOfDelta,
  copyVec,
  distance3d,
  horizontalDistance,
  isFiniteVec3,
  project,
  round2,
  vec,
  yawToward,
} from "./coordinates.ts";
import { findVisibleEntity, measureOf } from "./observation.ts";
import { createMinecraftNavigationRules } from "./rules.ts";
import {
  planSegment,
  segmentUnsupportedReason,
  walkVerificationEndpoints,
  type SegmentPlan,
} from "./segment.ts";
import type {
  MinecraftCompassDirection,
  MinecraftExploreRequest,
  MinecraftExploreResult,
  MinecraftExploreStatus,
  MinecraftNavigation,
  MinecraftNavigationBudget,
  MinecraftNavigationBudgetReport,
  MinecraftNavigationContinuation,
  MinecraftNavigationDependencies,
  MinecraftNavigationDiagnostics,
  MinecraftNavigationEvidence,
  MinecraftNavigationIngestSummary,
  MinecraftNavigationLimits,
  MinecraftNavigationMeasure,
  MinecraftNavigationMode,
  MinecraftNavigationScope,
  MinecraftNavigationSegmentReceipt,
  MinecraftNavigationSighting,
  MinecraftNavigationTaskKind,
  MinecraftNavigationUsage,
  MinecraftNavigationVec3,
  MinecraftTravelArrival,
  MinecraftTravelRequest,
  MinecraftTravelResult,
  MinecraftTravelStatus,
  MinecraftTravelTarget,
  MinecraftUnknownActionRecovery,
  MinecraftUnknownActionRecoveryResult,
} from "./types.ts";

const MAX_SEGMENT_DISTANCE = 8;
const MAX_RETAINED_DELEGATIONS = 16;
const DEFAULT_TRAVEL_MODES: readonly MinecraftNavigationMode[] = Object.freeze([
  "walk",
  "step",
  "drop",
]);
const SUPPORTED_MODES = new Set<MinecraftNavigationMode>([
  "walk",
  "step",
  "drop",
  "jump",
]);
const DEFAULT_REACH_RADIUS = 4.5;
const LANDING_POLL_MS = 100;
const MAX_LANDING_WAIT_MS = 1_500;

class NavigationStop extends Error {
  readonly status: string;
  readonly reason: string;

  constructor(status: string, reason: string) {
    super(reason);
    this.name = "NavigationStop";
    this.status = status;
    this.reason = reason;
  }
}

interface FrozenTravelIntent {
  readonly kind: "travel";
  readonly delegationId: string;
  readonly target: MinecraftTravelTarget;
  readonly arrival: MinecraftTravelArrival;
  readonly allowedModes: readonly MinecraftNavigationMode[];
  readonly targetSource: MinecraftTravelRequest["targetSource"] | null;
}

interface FrozenExploreIntent {
  readonly kind: "explore";
  readonly delegationId: string;
  readonly direction: MinecraftCompassDirection;
  readonly bearing: { readonly x: number; readonly z: number };
  readonly origin: MinecraftNavigationVec3;
  readonly distance: number;
  readonly maxLateral: number;
  readonly maxDescent: number | null;
  readonly stop: NonNullable<MinecraftExploreRequest["stop"]>;
  readonly allowedModes: readonly MinecraftNavigationMode[];
  readonly frontierPolicy: "probe" | "stop";
}

interface DelegationRecord {
  readonly id: string;
  readonly kind: MinecraftNavigationTaskKind;
  readonly intentKey: string;
  readonly scope: MinecraftNavigationScope | null;
  readonly limits: MinecraftNavigationLimits;
  readonly used: MinecraftNavigationUsage;
  readonly completed: boolean;
  readonly displacementUnknown: boolean;
  readonly exploreOrigin: MinecraftNavigationVec3 | null;
}

interface RunState {
  readonly intentKey: string;
  scope: MinecraftNavigationScope | null;
  limits: MinecraftNavigationLimits;
  used: MinecraftNavigationUsage;
  readonly runStartedAt: number;
  readonly trace: MinecraftNavigationVec3[];
  readonly segments: MinecraftNavigationSegmentReceipt[];
  readonly actions: MinecraftActionResult[];
  readonly captureIds: string[];
  readonly searchRuns: MinecraftNavigationEvidence["spatialSearchRuns"][number][];
  readonly diagnostics: string[];
  lastMeasure: MinecraftNavigationMeasure | null;
  startPose: MinecraftNavigationVec3 | null;
  changedCells: number;
  changedSections: number;
  lastSighting: MinecraftNavigationSighting | null;
  lastFrontier: MinecraftRouteFrontierResult["frontier"] | null;
  frontierBoundaries: string[];
  pendingFrontier: MinecraftNavigationVec3 | null;
  /** A dispatched movement could not be measured; never report it as zero. */
  displacementUnknown: boolean;
  /** Most recent capture ingested into the owner, to avoid duplicates. */
  lastIngestedCaptureId: string | null;
  /** The exact-feet horizontal offset was validated at the delegation start. */
  feetTargetOffsetChecked: boolean;
}

type UnresolvedReason =
  | "unknown_status"
  | "release_unconfirmed"
  | "effects_unknown";

interface UnresolvedAction {
  readonly actionId: string;
  readonly reason: UnresolvedReason;
}

interface ActiveRun {
  readonly delegationId: string;
  readonly controller: AbortController;
  reason: string;
}

interface SegmentExecution {
  readonly stopReason: string | null;
  readonly measure: MinecraftNavigationMeasure | null;
  readonly snapshot: MinecraftObservationSnapshot | null;
  readonly receipt: MinecraftNavigationSegmentReceipt;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isCompass(value: unknown): value is MinecraftCompassDirection {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(COMPASS_BEARINGS, value)
  );
}

function isValidMode(value: unknown): value is MinecraftNavigationMode {
  return typeof value === "string" && SUPPORTED_MODES.has(value as MinecraftNavigationMode);
}

function normalizeModes(
  value: readonly MinecraftNavigationMode[] | undefined
): readonly MinecraftNavigationMode[] | null {
  if (value === undefined) return DEFAULT_TRAVEL_MODES;
  if (!Array.isArray(value) || value.length === 0) return null;
  const unique: MinecraftNavigationMode[] = [];
  for (const mode of value) {
    if (!isValidMode(mode)) return null;
    if (!unique.includes(mode)) unique.push(mode);
  }
  return Object.freeze(unique);
}

function editAuthorizationProblem(
  authorization: { readonly dig?: unknown; readonly place?: unknown } | undefined
): string | null {
  if (
    (authorization?.dig !== undefined && authorization.dig !== false) ||
    (authorization?.place !== undefined && authorization.place !== false)
  ) {
    return "B09 does not authorize dig or place";
  }
  return null;
}

function normalizeTravel(
  request: MinecraftTravelRequest
): FrozenTravelIntent | string {
  if (typeof request.delegationId !== "string" || request.delegationId.length === 0) {
    return "delegationId must be a non-empty string";
  }
  const authProblem = editAuthorizationProblem(request.editAuthorization);
  if (authProblem !== null) return authProblem;
  const target = request.target;
  if (target === null || typeof target !== "object") {
    return "target is required";
  }
  if (target.kind !== "feet" && target.kind !== "cell" && target.kind !== "reach-block") {
    return "target.kind must be feet, cell or reach-block";
  }
  if (!isFiniteVec3(target.position)) {
    return "target.position must contain finite x, y and z";
  }
  if (
    target.kind === "cell" &&
    (!Number.isInteger(target.position.x) || !Number.isInteger(target.position.z))
  ) {
    return "a cell target requires integer x and z";
  }
  if (
    target.expectedBlock !== undefined &&
    (typeof target.expectedBlock !== "string" || target.expectedBlock.length === 0)
  ) {
    return "target.expectedBlock must be a non-empty string";
  }
  let arrival: MinecraftTravelArrival;
  if (request.arrival === undefined) {
    arrival =
      target.kind === "reach-block"
        ? Object.freeze({ kind: "reach-block" })
        : Object.freeze({ kind: "exact" });
  } else if (request.arrival.kind === "exact") {
    arrival = Object.freeze({ kind: "exact" });
  } else if (request.arrival.kind === "near") {
    if (
      typeof request.arrival.radius !== "number" ||
      !Number.isFinite(request.arrival.radius) ||
      request.arrival.radius < 0
    ) {
      return "a near arrival requires a non-negative finite radius";
    }
    arrival = Object.freeze({
      kind: "near",
      radius: request.arrival.radius,
      metric: request.arrival.metric ?? "3d",
    });
  } else if (request.arrival.kind === "reach-block") {
    arrival = Object.freeze({
      kind: "reach-block",
      radius: request.arrival.radius,
    });
  } else {
    return "arrival.kind must be exact, near or reach-block";
  }
  if (target.kind === "reach-block" && arrival.kind !== "reach-block") {
    return "a reach-block target requires a reach-block arrival";
  }
  if (arrival.kind === "reach-block") {
    if (target.kind !== "reach-block") {
      return "a reach-block arrival requires a reach-block target";
    }
    if (
      arrival.radius !== undefined &&
      (!Number.isFinite(arrival.radius) || arrival.radius <= 0)
    ) {
      return "arrival.radius must be a positive finite number";
    }
  }
  const allowedModes = normalizeModes(request.allowedModes);
  if (allowedModes === null) return "allowedModes contains an unsupported mode";
  return Object.freeze({
    kind: "travel",
    delegationId: request.delegationId,
    target: Object.freeze({
      kind: target.kind,
      position: copyVec(target.position),
      ...(target.expectedBlock === undefined
        ? {}
        : { expectedBlock: target.expectedBlock }),
    }),
    arrival,
    allowedModes,
    targetSource: request.targetSource ?? null,
  });
}

function normalizeExplore(
  request: MinecraftExploreRequest,
  fallbackOrigin: MinecraftNavigationVec3 | null
): FrozenExploreIntent | string {
  if (typeof request.delegationId !== "string" || request.delegationId.length === 0) {
    return "delegationId must be a non-empty string";
  }
  const authProblem = editAuthorizationProblem(request.editAuthorization);
  if (authProblem !== null) return authProblem;
  if (!isCompass(request.direction)) {
    return "direction must be one of N, NE, E, SE, S, SW, W, NW";
  }
  if (
    typeof request.distance !== "number" ||
    !Number.isFinite(request.distance) ||
    request.distance <= 0 ||
    request.distance > 2048
  ) {
    return "distance must be a finite number in (0, 2048]";
  }
  if (
    typeof request.maxLateral !== "number" ||
    !Number.isFinite(request.maxLateral) ||
    request.maxLateral < 0 ||
    request.maxLateral > 128
  ) {
    return "maxLateral must be a finite number in [0, 128]";
  }
  if (
    request.maxDescent !== undefined &&
    (typeof request.maxDescent !== "number" ||
      !Number.isFinite(request.maxDescent) ||
      request.maxDescent < 0 ||
      request.maxDescent > 128)
  ) {
    return "maxDescent must be a finite number in [0, 128]";
  }
  let origin: MinecraftNavigationVec3;
  if (request.origin === undefined) {
    if (fallbackOrigin === null) return "the measured start position is unavailable";
    origin = copyVec(fallbackOrigin);
  } else {
    if (!isFiniteVec3(request.origin)) return "origin must contain finite x, y and z";
    origin = copyVec(request.origin);
  }
  let stop: NonNullable<MinecraftExploreRequest["stop"]>;
  if (request.stop === undefined || request.stop.kind === "distance") {
    stop = Object.freeze({ kind: "distance" });
  } else if (request.stop.kind === "until-visible") {
    if (
      typeof request.stop.target !== "string" ||
      request.stop.target.trim().length === 0 ||
      request.stop.target.length > 64
    ) {
      return "until-visible requires a 1-64 character target";
    }
    if (
      request.stop.maxDistance !== undefined &&
      (typeof request.stop.maxDistance !== "number" ||
        !Number.isFinite(request.stop.maxDistance) ||
        request.stop.maxDistance <= 0 ||
        request.stop.maxDistance > 128)
    ) {
      return "until-visible maxDistance must be in (0, 128]";
    }
    stop = Object.freeze({
      kind: "until-visible",
      target: request.stop.target.trim(),
      ...(request.stop.maxDistance === undefined
        ? {}
        : { maxDistance: request.stop.maxDistance }),
    });
  } else {
    return "stop.kind must be distance or until-visible";
  }
  const allowedModes = normalizeModes(request.allowedModes);
  if (allowedModes === null) return "allowedModes contains an unsupported mode";
  if (request.unknownFrontierPolicy !== undefined && request.unknownFrontierPolicy !== "probe" && request.unknownFrontierPolicy !== "stop") {
    return "unknownFrontierPolicy must be probe or stop";
  }
  return Object.freeze({
    kind: "explore",
    delegationId: request.delegationId,
    direction: request.direction,
    bearing: Object.freeze({ ...COMPASS_BEARINGS[request.direction] }),
    origin,
    distance: request.distance,
    maxLateral: request.maxLateral,
    maxDescent: request.maxDescent ?? 8,
    stop,
    allowedModes,
    frontierPolicy: request.unknownFrontierPolicy ?? "probe",
  });
}

function isIntegralOffset(a: number, b: number): boolean {
  const delta = a - b;
  return Math.abs(delta - Math.round(delta)) <= 1e-6;
}

function sameNavigationScope(
  a: MinecraftNavigationScope,
  b: MinecraftNavigationScope
): boolean {
  return (
    a.worldIdentity === b.worldIdentity &&
    a.worldGeneration === b.worldGeneration &&
    a.backendWorldId === b.backendWorldId &&
    a.dimension === b.dimension &&
    a.sourceEpoch === b.sourceEpoch &&
    a.spatialSessionId === b.spatialSessionId &&
    a.environmentRevision === b.environmentRevision
  );
}

function intentKeyOf(intent: FrozenTravelIntent | FrozenExploreIntent): string {
  if (intent.kind === "travel") {
    return JSON.stringify({
      kind: "travel",
      target: intent.target,
      arrival: intent.arrival,
      allowedModes: intent.allowedModes,
      targetSource: intent.targetSource,
    });
  }
  return JSON.stringify({
    kind: "explore",
    direction: intent.direction,
    origin: intent.origin,
    distance: intent.distance,
    maxLateral: intent.maxLateral,
    maxDescent: intent.maxDescent,
    stop: intent.stop,
    allowedModes: intent.allowedModes,
    frontierPolicy: intent.frontierPolicy,
  });
}

function evidenceOf(state: RunState): MinecraftNavigationEvidence {
  return Object.freeze({
    captureIds: Object.freeze([...state.captureIds]),
    actionIds: Object.freeze(state.actions.map((action) => action.actionId)),
    operationIds: Object.freeze([] as string[]),
    spatialSearchRuns: Object.freeze([...state.searchRuns]),
  });
}

function usageOf(state: RunState, now: number): MinecraftNavigationUsage {
  return addNavigationUsage(state.used, {
    wallTimeMs: Math.max(0, now - state.runStartedAt),
  });
}

function stopStatusExplore(reason: string): MinecraftExploreStatus {
  return reason === "lateral_drift" || reason === "descent_limit"
    ? "BLOCKED"
    : "STOPPED";
}

export function createMinecraftNavigation(
  dependencies: MinecraftNavigationDependencies
): MinecraftNavigation {
  const body = dependencies.body;
  const spatial = dependencies.spatial;
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? ((ms: number) => defaultSleep(ms));
  const rules = createMinecraftNavigationRules();

  const records = new Map<string, DelegationRecord>();
  let active: ActiveRun | null = null;
  let completedDelegations = 0;
  let busyRejections = 0;
  let cancelledDelegations = 0;
  let recoveredUnknownActions = 0;
  let unresolved: UnresolvedAction | null = null;

  function readDiagnostics(): MinecraftNavigationDiagnostics {
    return Object.freeze({
      active: active !== null,
      activeDelegationId: active?.delegationId ?? null,
      unresolvedActionId: unresolved?.actionId ?? null,
      retainedDelegations: records.size,
      completedDelegations,
      busyRejections,
      cancelledDelegations,
      recoveredUnknownActions,
    });
  }

  async function acknowledgeUnknownAction(
    recovery: MinecraftUnknownActionRecovery
  ): Promise<MinecraftUnknownActionRecoveryResult> {
    const recoveryResult = (
      cleared: boolean,
      reason: string,
      actionId: string | null
    ): MinecraftUnknownActionRecoveryResult =>
      Object.freeze({ cleared, reason, actionId });
    if (
      (recovery as unknown) === null ||
      typeof recovery !== "object" ||
      typeof recovery.actionId !== "string" ||
      recovery.actionId.length === 0
    ) {
      return recoveryResult(
        false,
        "action_id_required",
        unresolved?.actionId ?? null
      );
    }
    if (unresolved === null || unresolved.actionId !== recovery.actionId) {
      return recoveryResult(
        false,
        "unknown_action_mismatch",
        unresolved?.actionId ?? null
      );
    }
    if (
      recovery.resolution !== "confirmed_stopped" &&
      recovery.resolution !== "effect_confirmed" &&
      recovery.resolution !== "effect_absent"
    ) {
      return recoveryResult(false, "invalid_resolution", unresolved.actionId);
    }
    if (
      unresolved.reason === "release_unconfirmed" &&
      recovery.resolution !== "confirmed_stopped"
    ) {
      return recoveryResult(false, "stop_not_confirmed", unresolved.actionId);
    }
    const reconcile = dependencies.reconcileUnknownAction;
    if (reconcile === undefined) {
      return recoveryResult(
        false,
        "reconciliation_unavailable",
        unresolved.actionId
      );
    }
    let reconciled: Awaited<ReturnType<NonNullable<typeof reconcile>>>;
    try {
      reconciled = await reconcile({
        actionId: recovery.actionId,
        reason: unresolved.reason,
      });
    } catch {
      return recoveryResult(false, "reconciliation_failed", unresolved.actionId);
    }
    if (
      reconciled === null ||
      reconciled.actionId !== recovery.actionId ||
      reconciled.resolution !== recovery.resolution
    ) {
      return recoveryResult(false, "reconciliation_mismatch", unresolved.actionId);
    }
    unresolved = null;
    recoveredUnknownActions += 1;
    return recoveryResult(true, reconciled.resolution, recovery.actionId);
  }

  function lockUnresolved(action: MinecraftActionResult): void {
    if (action.startedAt === null) return;
    const releaseUnconfirmed =
      action.controlState !== null &&
      action.controlState.releaseConfirmed === false;
    if (
      action.status === "unknown" ||
      releaseUnconfirmed ||
      action.effectsKnown === false
    ) {
      unresolved = Object.freeze({
        actionId: action.actionId,
        reason: releaseUnconfirmed
          ? "release_unconfirmed"
          : action.status === "unknown"
            ? "unknown_status"
            : "effects_unknown",
      });
    }
  }

  function cancel(reason = "cancelled"): void {
    if (active === null) return;
    active.reason = reason;
    active.controller.abort(reason);
  }

  function retain(record: DelegationRecord): void {
    records.set(record.id, record);
    if (records.size <= MAX_RETAINED_DELEGATIONS) return;
    for (const [id, entry] of records) {
      if (id === record.id) continue;
      if (entry.completed) {
        records.delete(id);
        if (records.size <= MAX_RETAINED_DELEGATIONS) return;
      }
    }
    for (const id of records.keys()) {
      if (id === record.id) continue;
      records.delete(id);
      if (records.size <= MAX_RETAINED_DELEGATIONS) return;
    }
  }

  function freezeScope(): { scope: MinecraftNavigationScope | null; problem: string | null } {
    const diagnostics = spatial.readDiagnostics();
    const identity = body.readEnvironmentIdentity();
    if (!diagnostics.initialized || diagnostics.closed) {
      return { scope: null, problem: "spatial memory is not initialized" };
    }
    if (
      typeof identity.dimension !== "string" ||
      identity.dimension.length === 0 ||
      identity.dimension === "unknown"
    ) {
      return { scope: null, problem: "the current dimension is unknown" };
    }
    if (
      diagnostics.adapterWorldIdentity !== identity.worldIdentity ||
      diagnostics.sourceEpoch !== identity.sourceEpoch
    ) {
      return {
        scope: null,
        problem:
          "the spatial owner does not belong to the adapter's current world/epoch",
      };
    }
    return {
      scope: Object.freeze({
        worldIdentity: identity.worldIdentity,
        worldGeneration: diagnostics.worldGeneration,
        backendWorldId: diagnostics.backendWorldId,
        spatialSessionId: diagnostics.sessionId,
        dimension: identity.dimension,
        sourceEpoch: identity.sourceEpoch,
        environmentRevision: identity.environmentRevision,
      }),
      problem: null,
    };
  }

  function scopeChanged(scope: MinecraftNavigationScope): boolean {
    const diagnostics = spatial.readDiagnostics();
    const identity = body.readEnvironmentIdentity();
    return (
      !diagnostics.initialized ||
      diagnostics.closed ||
      diagnostics.adapterWorldIdentity !== scope.worldIdentity ||
      diagnostics.backendWorldId !== scope.backendWorldId ||
      diagnostics.sourceEpoch !== scope.sourceEpoch ||
      diagnostics.sessionId !== scope.spatialSessionId ||
      identity.worldIdentity !== scope.worldIdentity ||
      identity.dimension !== scope.dimension ||
      identity.sourceEpoch !== scope.sourceEpoch ||
      identity.environmentRevision !== scope.environmentRevision
    );
  }

  function measureNow(): {
    snapshot: MinecraftObservationSnapshot;
    measure: MinecraftNavigationMeasure;
  } | null {
    const snapshot = body.captureSnapshot({ navigationSampleRadius: 1 });
    const measure = measureOf(snapshot);
    if (measure.onlineState !== "online" || measure.feet === null) return null;
    return { snapshot, measure };
  }

  function assertScopeAndSignal(state: RunState, signal: AbortSignal): void {
    if (signal.aborted) {
      throw new NavigationStop("cancelled", active?.reason ?? "cancelled");
    }
    if (unresolved !== null) {
      throw new NavigationStop("blocked", "unknown_recovery_required");
    }
    if (state.scope !== null && scopeChanged(state.scope)) {
      throw new NavigationStop("scope_changed", "scope_changed");
    }
  }

  function assertDispatchAllowed(state: RunState, signal: AbortSignal): void {
    assertScopeAndSignal(state, signal);
    const projected =
      state.used.wallTimeMs + Math.max(0, now() - state.runStartedAt);
    if (projected > state.limits.maxWallTimeMs) {
      throw new NavigationStop("timeout", "maxWallTimeMs");
    }
  }

  function budgetProblem(state: RunState): string | null {
    const projected = state.used.wallTimeMs + Math.max(0, now() - state.runStartedAt);
    return exhaustedField(state.limits, state.used, projected);
  }

  function scheduleRemaining(state: RunState): number {
    const projected = state.used.wallTimeMs + Math.max(0, now() - state.runStartedAt);
    return Math.max(1, state.limits.maxWallTimeMs - projected);
  }

  async function measureAfterMovement(
    state: RunState,
    signal: AbortSignal
  ): Promise<{ snapshot: MinecraftObservationSnapshot; measure: MinecraftNavigationMeasure } | null> {
    let latest: {
      snapshot: MinecraftObservationSnapshot;
      measure: MinecraftNavigationMeasure;
    } | null;
    try {
      latest = measureNow();
    } catch (error) {
      return null;
    }
    if (latest === null) return null;
    if (latest.measure.onGround === true) return latest;
    const deadline =
      now() + Math.min(MAX_LANDING_WAIT_MS, state.limits.perSegmentTimeoutMs);
    while (now() < deadline) {
      if (signal.aborted) break;
      await sleep(LANDING_POLL_MS, signal);
      try {
        latest = measureNow();
      } catch {
        break;
      }
      if (latest === null) return null;
      if (latest.measure.onGround === true) return latest;
    }
    return latest;
  }

  async function ingest(
    state: RunState,
    snapshot: MinecraftObservationSnapshot
  ): Promise<MinecraftNavigationIngestSummary | null> {
    state.captureIds.push(snapshot.captureId);
    state.lastIngestedCaptureId = snapshot.captureId;
    try {
      const report = await spatial.ingestSnapshot(snapshot);
      state.changedCells += report.changedCells;
      state.changedSections += report.changedSections;
      return Object.freeze({
        accepted: report.accepted,
        changedCells: report.changedCells,
        changedSections: report.changedSections,
        gaps: report.gaps,
        ok: report.ok,
      });
    } catch (error) {
      state.diagnostics.push(`spatial ingestion failed: ${String(error)}`);
      return null;
    }
  }

  function charge(
    state: RunState,
    delta: Partial<MinecraftNavigationUsage>
  ): void {
    state.used = addNavigationUsage(state.used, delta);
  }

  async function searchOnce(
    state: RunState,
    intent: FrozenTravelIntent | FrozenExploreIntent,
    target: MinecraftNavigationVec3,
    arrival: { readonly kind: "exact" | "near"; readonly radius?: number; readonly coordinates?: "continuous" | "cell" },
    goalMetric: "3d" | "horizontal",
    corridor: { readonly origin: MinecraftNavigationVec3; readonly bearing: { readonly x: number; readonly z: number }; readonly maxLateral: number } | undefined,
    signal: AbortSignal
  ): Promise<MinecraftRouteSearchResult> {
    const remaining = scheduleRemaining(state);
    const result = await spatial.searchRouteCandidate({
      dim: state.scope?.dimension ?? body.readEnvironmentIdentity().dimension,
      target,
      body: Object.freeze({
        feet: state.lastMeasure?.feet ?? target,
        width: 0.6,
        height: 1.8,
        pose: "standing" as const,
      }),
      rules,
      arrival,
      goalMetric,
      allowed: intent.allowedModes,
      ...(corridor === undefined ? {} : { corridor }),
      budget: {
        maxNodes: Math.max(1, state.limits.maxSearchNodes - state.used.searchNodes),
        maxEdges: Math.max(1, state.limits.maxSearchEdges - state.used.searchEdges),
        maxSurfaceReads: Math.max(
          1,
          state.limits.maxSurfaceReads - state.used.surfaceReads
        ),
        maxSections: Math.max(
          1,
          Math.min(16, state.limits.maxSections - state.used.sectionsPrepared)
        ),
        maxSearchMs: Math.min(2_000, remaining),
        deadlineMs: now() + remaining,
        maxPrepareSections: Math.max(
          0,
          Math.min(8, state.limits.maxSections - state.used.sectionsPrepared)
        ),
      },
      signal,
      clock: now,
    });
    state.searchRuns.push(
      Object.freeze({
        status: result.status,
        evaluatedAt: result.evaluatedAt,
        unavailableSections: result.unavailableSections.length,
      })
    );
    charge(state, {
      searchRuns: 1,
      searchNodes: result.stats.nodesExpanded,
      searchEdges: result.stats.edgesEvaluated,
      surfaceReads: result.stats.surfaceReads,
      sectionsPrepared: Math.max(
        0,
        (result.preparation?.prepared ?? 0) -
          (result.preparation?.alreadyResident ?? 0)
      ),
    });
    return result;
  }

  async function verifyPlan(
    state: RunState,
    plan: SegmentPlan,
    actual: MinecraftNavigationVec3,
    signal: AbortSignal
  ): Promise<{ readonly ok: boolean; readonly reason: string; readonly detail: string }> {
    const dim = body.readEnvironmentIdentity().dimension;
    const checks: {
      readonly kind: MinecraftNavigationMode;
      readonly from: MinecraftNavigationVec3;
      readonly to: MinecraftNavigationVec3;
      readonly plannedFrom?: MinecraftNavigationVec3;
    }[] =
      plan.kind === "walk"
        ? walkVerificationEndpoints(plan, actual).map((pair) =>
            Object.freeze({ kind: "walk" as const, ...pair })
          )
        : [
            Object.freeze({
              kind: plan.kind,
              from: actual,
              to: plan.expectedTo,
              plannedFrom: plan.transitions[0]?.from,
            }),
          ];
    for (const check of checks) {
      if (state.used.verifications >= state.limits.maxVerifications) {
        throw new NavigationStop("budget", "maxVerifications");
      }
      const verdict: MinecraftRouteTransitionVerdict =
        await spatial.verifyRouteTransition({
          dim,
          kind: check.kind,
          from: check.from,
          to: check.to,
          ...(check.plannedFrom === undefined
            ? {}
            : { plannedFrom: check.plannedFrom }),
          body: Object.freeze({
            feet: check.from,
            width: 0.6,
            height: 1.8,
            pose: "standing" as const,
          }),
          rules,
          maxPrepareSections: Math.max(
            0,
            Math.min(8, state.limits.maxSections - state.used.sectionsPrepared)
          ),
          signal,
          clock: now,
        });
      charge(state, {
        verifications: 1,
        sectionsPrepared: Math.max(
          0,
          (verdict.preparation?.prepared ?? 0) -
            (verdict.preparation?.alreadyResident ?? 0)
        ),
      });
      if (verdict.status !== "OPEN") {
        return {
          ok: false,
          reason: "invalidated",
          detail: `${verdict.status}: ${verdict.reasons[0]?.detail ?? "transition is not current"}`,
        };
      }
    }
    return { ok: true, reason: "", detail: "" };
  }

  async function executePlan(
    state: RunState,
    plan: SegmentPlan,
    actual: MinecraftNavigationVec3,
    signal: AbortSignal,
    index: number
  ): Promise<SegmentExecution> {
    const actionIds: string[] = [];
    const actionStatuses: string[] = [];
    const timeoutMs = Math.max(
      100,
      Math.min(state.limits.perSegmentTimeoutMs, scheduleRemaining(state))
    );
    let stopReason: string | null = null;
    let observedStopReason: string | null = null;
    let actionDispatched = false;
    assertDispatchAllowed(state, signal);
    if (plan.kind === "walk") {
      if (plan.direction === null) {
        stopReason = "unsupported_mode";
      } else {
        if (state.used.actions + 1 > state.limits.maxActions) {
          throw new NavigationStop("budget", "maxActions");
        }
        assertDispatchAllowed(state, signal);
        const diagonal = plan.delta.x !== 0 && plan.delta.z !== 0;
        const action = await body.actions.moveStep({
          direction: plan.direction,
          distance: plan.cells * (diagonal ? Math.SQRT2 : 1),
          maxDurationMs: Math.max(100, Math.min(timeoutMs, 5_000)),
          timeoutMs: Math.max(100, timeoutMs),
          signal,
        });
        actionDispatched = true;
        lockUnresolved(action);
        charge(state, { actions: 1 });
        state.actions.push(action);
        actionIds.push(action.actionId);
        actionStatuses.push(action.status);
        observedStopReason = action.stopReason;
        if (action.status === "rejected" || action.status === "failed") {
          stopReason = "action_failed";
        } else if (action.status === "unknown") {
          stopReason = "action_unknown";
        } else if (action.status === "cancelled") {
          stopReason = "cancelled";
        } else if (
          action.stopReason === "blocked" ||
          action.stopReason === "hazard" ||
          action.stopReason === "edge" ||
          action.stopReason === "terrain_unknown"
        ) {
          stopReason = "blocked";
        } else if (action.stopReason === "lateral_deviation") {
          stopReason = "deviation";
        } else if (action.stopReason === "position_unreadable") {
          stopReason = "measure_unavailable";
        }
      }
    } else {
      if (state.used.actions + 2 > state.limits.maxActions) {
        throw new NavigationStop("budget", "maxActions");
      }
      assertDispatchAllowed(state, signal);
      const look = await body.actions.look({
        yaw: yawToward(actual, plan.expectedTo),
        pitch: 0,
        timeoutMs: Math.max(100, timeoutMs),
        signal,
      });
      actionDispatched = true;
      lockUnresolved(look);
      charge(state, { actions: 1 });
      state.actions.push(look);
      actionIds.push(look.actionId);
      actionStatuses.push(look.status);
      if (look.status === "rejected" || look.status === "failed") {
        stopReason = "action_failed";
      } else if (look.status === "unknown") {
        stopReason = "action_unknown";
      } else if (look.status === "cancelled") {
        stopReason = "cancelled";
      }
      if (stopReason !== null) {
        observedStopReason = look.stopReason;
      }
      const walkKey = {
        forward: true,
        ...(plan.kind === "step" || plan.kind === "jump" ? { jump: true } : {}),
      };
      if (stopReason === null) {
        assertDispatchAllowed(state, signal);
        if (state.used.actions + 1 > state.limits.maxActions) {
          throw new NavigationStop("budget", "maxActions");
        }
        const jumpDistance = Math.hypot(plan.delta.x, plan.delta.z);
        const press = await body.actions.pressKeys({
          keys: walkKey,
          durationMs:
            plan.kind === "jump"
              ? jumpDistance >= 2
                ? 600
                : 450
              : plan.kind === "step"
                ? 350
                : 250,
          timeoutMs: Math.max(100, timeoutMs),
          signal,
        });
        actionDispatched = true;
        lockUnresolved(press);
        charge(state, { actions: 1 });
        state.actions.push(press);
        actionIds.push(press.actionId);
        actionStatuses.push(press.status);
        observedStopReason = press.stopReason;
        if (press.status === "rejected" || press.status === "failed") {
          stopReason = "action_failed";
        } else if (press.status === "unknown") {
          stopReason = "action_unknown";
        } else if (press.status === "cancelled") {
          stopReason = "cancelled";
        }
      }
    }

    let measured: { snapshot: MinecraftObservationSnapshot; measure: MinecraftNavigationMeasure } | null = null;
    let ingestSummary: MinecraftNavigationIngestSummary | null = null;
    let deviation: number | null = null;
    let moved: number | null = null;
    if (actionDispatched) {
      measured = await measureAfterMovement(state, signal);
      if (measured === null) {
        state.displacementUnknown = true;
        stopReason = stopReason ?? "measure_unavailable";
      } else {
        const feet = measured.measure.feet;
        moved = feet === null ? null : horizontalDistance(actual, feet);
        if (feet === null) {
          state.displacementUnknown = true;
          stopReason = stopReason ?? "measure_unavailable";
        }
        if (plan.kind === "walk") {
          if (feet === null) {
            // Already classified above.
          } else if (stopReason === null) {
            deviation = distance3d(feet, plan.expectedTo);
            if ((moved ?? 0) < 0.05) {
              stopReason = "no_progress";
            } else if (
              observedStopReason !== "time_limit" &&
              observedStopReason !== "overshoot" &&
              deviation > 1.25
            ) {
              stopReason = "deviation";
            }
          } else {
            deviation = distance3d(feet, plan.expectedTo);
          }
        } else if (feet === null) {
          // Already classified above.
        } else if (stopReason === null) {
          deviation = distance3d(feet, plan.expectedTo);
          const sameColumn =
            Math.floor(feet.x) === Math.floor(plan.expectedTo.x) &&
            Math.floor(feet.z) === Math.floor(plan.expectedTo.z) &&
            Math.abs(feet.y - plan.expectedTo.y) <= 0.6;
          if (!sameColumn) stopReason = "deviation";
          else if (measured.measure.onGround !== true) {
            stopReason = "landing_unconfirmed";
          }
        }
        if (measured.measure.feet !== null) {
          state.trace.push(copyVec(measured.measure.feet));
          try {
            spatial.recordMeasuredStance(
              measured.measure.feet,
              measured.measure.dimension
            );
          } catch (error) {
            state.diagnostics.push(`measured stance was not recorded: ${String(error)}`);
          }
        }
        ingestSummary = await ingest(state, measured.snapshot);
        state.lastMeasure = measured.measure;
      }
    }

    if (actionDispatched && moved === null) {
      state.displacementUnknown = true;
    }
    charge(
      state,
      moved === null ? { segments: 1 } : { segments: 1, distance: moved }
    );
    const receipt: MinecraftNavigationSegmentReceipt = Object.freeze({
      index,
      kind: plan.kind,
      from: copyVec(actual),
      expectedTo: copyVec(plan.expectedTo),
      measuredTo: measured?.measure.feet ?? null,
      actionIds: Object.freeze(actionIds),
      actionStatuses: Object.freeze(actionStatuses),
      movedHorizontal: moved === null ? null : round2(moved),
      deviation: deviation === null ? null : round2(deviation),
      stopReason: stopReason ?? observedStopReason,
      ingest: ingestSummary,
    });
    state.segments.push(receipt);
    return Object.freeze({
      stopReason,
      measure: measured?.measure ?? null,
      snapshot: measured?.snapshot ?? null,
      receipt,
    });
  }

  function arrivalSatisfied(
    intent: FrozenTravelIntent,
    measure: MinecraftNavigationMeasure
  ): boolean {
    const feet = measure.feet;
    if (feet === null || measure.onGround !== true) return false;
    const target = intent.target.position;
    switch (intent.arrival.kind) {
      case "exact":
        if (intent.target.kind === "cell") {
          return (
            Math.floor(feet.x) === Math.floor(target.x) &&
            Math.floor(feet.z) === Math.floor(target.z) &&
            Math.abs(feet.y - target.y) <= 0.01
          );
        }
        return (
          horizontalDistance(feet, target) <= 0.12 &&
          Math.abs(feet.y - target.y) <= 0.05
        );
      case "near":
        return (
          arrivalDistance(
            intent.target.kind === "cell"
              ? vec(target.x + 0.5, target.y, target.z + 0.5)
              : target,
            intent.arrival.metric ?? "3d",
            feet
          ) <= intent.arrival.radius
        );
      case "reach-block": {
        const radius = intent.arrival.radius ?? DEFAULT_REACH_RADIUS;
        const center = vec(target.x + 0.5, target.y + 0.5, target.z + 0.5);
        const eye = measure.eye ?? vec(feet.x, feet.y + 1.62, feet.z);
        // One 3D reach sphere, matching the interaction distance; horizontal
        // and vertical bounds are not combined independently.
        return distance3d(eye, center) <= radius;
      }
    }
  }

  function travelRemaining(
    intent: FrozenTravelIntent,
    feet: MinecraftNavigationVec3
  ): number {
    const target = intent.target.position;
    if (intent.arrival.kind === "near") {
      return arrivalDistance(
        intent.target.kind === "cell"
          ? vec(target.x + 0.5, target.y, target.z + 0.5)
          : target,
        intent.arrival.metric ?? "3d",
        feet
      );
    }
    if (intent.arrival.kind === "reach-block") {
      const eye = vec(feet.x, feet.y + 1.62, feet.z);
      return Math.max(
        0,
        distance3d(eye, vec(target.x + 0.5, target.y + 0.5, target.z + 0.5)) -
          (intent.arrival.radius ?? DEFAULT_REACH_RADIUS)
      );
    }
    return distance3d(feet, target);
  }

  function travelSearchTarget(
    intent: FrozenTravelIntent,
    feet: MinecraftNavigationVec3
  ): {
    target: MinecraftNavigationVec3;
    arrival: {
      kind: "exact" | "near";
      radius?: number;
      coordinates?: "continuous" | "cell";
    };
    goalMetric: "3d" | "horizontal";
  } {
    const target = intent.target.position;
    if (intent.arrival.kind === "reach-block") {
      return {
        target: vec(target.x + 0.5, feet.y, target.z + 0.5),
        arrival: {
          kind: "near",
          radius: intent.arrival.radius ?? DEFAULT_REACH_RADIUS,
          coordinates: "continuous",
        },
        goalMetric: "horizontal",
      };
    }
    if (intent.target.kind === "cell") {
      return {
        target: cellTargetStance(
          { x: target.x, z: target.z, footY: target.y },
          feet
        ),
        arrival:
          intent.arrival.kind === "near"
            ? {
                kind: "near",
                radius: intent.arrival.radius,
                coordinates: "cell",
              }
            : { kind: "exact" },
        goalMetric: intent.arrival.kind === "near" ? (intent.arrival.metric ?? "3d") : "3d",
      };
    }
    return {
      target: copyVec(target),
      arrival:
        intent.arrival.kind === "near"
          ? {
              kind: "near",
              radius: intent.arrival.radius,
              coordinates: "continuous",
            }
          : { kind: "exact" },
      goalMetric: intent.arrival.kind === "near" ? (intent.arrival.metric ?? "3d") : "3d",
    };
  }

  function buildTravel(
    intent: FrozenTravelIntent,
    state: RunState,
    status: MinecraftTravelStatus,
    stopReason: string
  ): MinecraftTravelResult {
    const measured = state.lastMeasure;
    const feet = measured?.feet ?? state.startPose;
    const used = usageOf(state, now());
    const remaining =
      feet === null ? null : round2(travelRemaining(intent, feet));
    const targetDistance =
      state.startPose === null
        ? null
        : round2(travelRemaining(intent, state.startPose));
    const travelled =
      state.startPose === null || feet === null
        ? 0
        : round2(horizontalDistance(state.startPose, feet));
    const completed = status === "ARRIVED";
    const continuation = buildContinuation(
      state,
      intent,
      status === "FAILED" || status === "UNAVAILABLE" || status === "BUSY",
      completed
    );
    return Object.freeze({
      status,
      stopReason,
      delegationId: intent.delegationId,
      taskKind: "travel",
      originalTarget: intent.target,
      arrival: intent.arrival,
      targetSource: intent.targetSource ?? null,
      allowedModes: intent.allowedModes,
      scope: state.scope,
      start: state.startPose,
      lastPosition: feet,
      lastMeasure: measured,
      progress: Object.freeze({
        targetDistance,
        remainingDistance: remaining,
        travelledDistance: travelled,
        verticalDelta:
          state.startPose === null || feet === null
            ? 0
            : round2(feet.y - state.startPose.y),
        lastConfirmedSegment: state.segments.length,
      }),
      budget: budgetReport(state.limits, used),
      trace: Object.freeze(state.trace.map(copyVec)),
      segments: Object.freeze([...state.segments]),
      actions: Object.freeze([...state.actions]),
      evidence: evidenceOf(state),
      continuation,
      displacementUnknown: state.displacementUnknown,
      diagnostics: Object.freeze([...state.diagnostics]),
      summary: `travel_to ${status} (${stopReason}); position=${feet === null ? "unknown" : `${round2(feet.x)},${round2(feet.y)},${round2(feet.z)}`}; remaining=${remaining ?? "unknown"}; segments=${state.segments.length}`,
    });
  }

  function buildExplore(
    intent: FrozenExploreIntent,
    state: RunState,
    status: MinecraftExploreStatus,
    stopReason: string
  ): MinecraftExploreResult {
    const measured = state.lastMeasure;
    const feet = measured?.feet ?? state.startPose;
    const used = usageOf(state, now());
    const projection =
      feet === null ? { along: 0, lateral: 0 } : project(intent.origin, intent.bearing, feet);
    const completed = status === "EXPLORED";
    const continuation = buildContinuation(
      state,
      intent,
      status === "FAILED" || status === "UNAVAILABLE" || status === "BUSY",
      completed
    );
    return Object.freeze({
      status,
      stopReason,
      delegationId: intent.delegationId,
      taskKind: "explore",
      direction: intent.direction,
      bearing: intent.bearing,
      origin: intent.origin,
      distance: intent.distance,
      maxLateral: intent.maxLateral,
      maxDescent: intent.maxDescent,
      stop: intent.stop,
      allowedModes: intent.allowedModes,
      scope: state.scope,
      start: state.startPose,
      lastPosition: feet,
      lastMeasure: measured,
      progress: Object.freeze({
        along: round2(projection.along),
        lateral: round2(projection.lateral),
        horizontalNet:
          state.startPose === null || feet === null
            ? 0
            : round2(horizontalDistance(state.startPose, feet)),
        verticalDelta:
          state.startPose === null || feet === null
            ? 0
            : round2(feet.y - state.startPose.y),
        changedCells: state.changedCells,
        changedSections: state.changedSections,
        frontierProbes: state.used.frontierProbes,
      }),
      sighting: state.lastSighting,
      frontier: Object.freeze({
        probes: state.used.frontierProbes,
        last: state.lastFrontier,
        boundaries: Object.freeze([...state.frontierBoundaries]),
      }),
      budget: budgetReport(state.limits, used),
      trace: Object.freeze(state.trace.map(copyVec)),
      segments: Object.freeze([...state.segments]),
      actions: Object.freeze([...state.actions]),
      evidence: evidenceOf(state),
      continuation,
      displacementUnknown: state.displacementUnknown,
      diagnostics: Object.freeze([...state.diagnostics]),
      summary: `explore_toward ${status} (${stopReason}); along=${round2(projection.along)}/${intent.distance}; lateral=${round2(projection.lateral)}/${intent.maxLateral}; newCells=${state.changedCells}; segments=${state.segments.length}`,
    });
  }

  function buildContinuation(
    state: RunState,
    intent: FrozenTravelIntent | FrozenExploreIntent,
    hardFailure: boolean,
    completed: boolean
  ): MinecraftNavigationContinuation | null {
    if (hardFailure || state.scope === null) return null;
    const locked = unresolved !== null || state.displacementUnknown;
    return Object.freeze({
      eligible: !completed && !locked,
      delegationId: intent.delegationId,
      kind: intent.kind,
      scope: state.scope,
      limits: state.limits,
      used: usageOf(state, now()),
      extendable: Object.freeze([
        "maxWallTimeMs",
        "maxDistance",
        "maxSegments",
        "maxActions",
        "maxSearchRuns",
        "maxSearchNodes",
        "maxSearchEdges",
        "maxSurfaceReads",
        "maxSections",
        "maxVerifications",
        "maxFrontierProbes",
        "maxReplans",
        "perSegmentTimeoutMs",
      ] as (keyof MinecraftNavigationBudget)[]),
      reason: completed
        ? "the delegation completed"
        : unresolved !== null
          ? "unknown action or unconfirmed control release must be reconciled"
          : state.displacementUnknown
            ? "a dispatched movement could not be measured"
            : "continue with the same frozen intent and extendable budget",
    });
  }

  function recordOf(
    intent: FrozenTravelIntent | FrozenExploreIntent,
    state: RunState,
    completed: boolean
  ): DelegationRecord {
    return Object.freeze({
      id: intent.delegationId,
      kind: intent.kind,
      intentKey: state.intentKey,
      scope: state.scope,
      limits: state.limits,
      used: usageOf(state, now()),
      completed,
      displacementUnknown: state.displacementUnknown,
      exploreOrigin:
        intent.kind === "explore" ? intent.origin : null,
    });
  }

  function prepareContinuation(
    kind: MinecraftNavigationTaskKind,
    delegationId: string,
    continuation: { readonly delegationId: string; readonly extendBudget?: MinecraftNavigationBudget } | undefined,
    intentKey: string,
    budget: MinecraftNavigationBudget | undefined
  ):
    | {
        readonly ok: true;
        readonly limits: MinecraftNavigationLimits;
        readonly used: MinecraftNavigationUsage;
        readonly scope: MinecraftNavigationScope | null;
      }
    | { readonly ok: false; readonly reason: string } {
    if (unresolved !== null) {
      return { ok: false, reason: "unknown_recovery_required" };
    }
    if (continuation === undefined) {
      if (records.has(delegationId)) {
        return { ok: false, reason: "delegation_id_reused" };
      }
      let limits: MinecraftNavigationLimits;
      try {
        limits = resolveNavigationLimits(budget);
      } catch (error) {
        return { ok: false, reason: `invalid_budget: ${String(error)}` };
      }
      return {
        ok: true,
        limits,
        used: EMPTY_NAVIGATION_USAGE,
        scope: null,
      };
    }
    if (continuation.delegationId !== delegationId) {
      return { ok: false, reason: "continuation_delegation_mismatch" };
    }
    const record = records.get(continuation.delegationId);
    if (record === undefined) {
      return { ok: false, reason: "unknown_continuation" };
    }
    if (record.completed) {
      return { ok: false, reason: "delegation_completed" };
    }
    if (record.kind !== kind) {
      return { ok: false, reason: "continuation_kind_mismatch" };
    }
    if (record.intentKey !== intentKey) {
      return { ok: false, reason: "intent_mismatch" };
    }
    if (record.scope === null) {
      return { ok: false, reason: "continuation_scope_unknown" };
    }
    if (record.displacementUnknown) {
      return { ok: false, reason: "displacement_unknown" };
    }
    let limits: MinecraftNavigationLimits;
    try {
      limits = extendNavigationLimits(record.limits, continuation.extendBudget);
    } catch (error) {
      return { ok: false, reason: `invalid_budget_extension: ${String(error)}` };
    }
    return { ok: true, limits, used: record.used, scope: record.scope };
  }

  function offlineResult(
    request: MinecraftTravelRequest,
    intent: FrozenTravelIntent,
    status: MinecraftTravelStatus,
    stopReason: string
  ): MinecraftTravelResult {
    let limits = DEFAULT_NAVIGATION_LIMITS;
    try {
      limits = resolveNavigationLimits(request.budget);
    } catch {
      // The validation path reports the bad budget; the offline report keeps defaults.
    }
    const state = blankState(intentKeyOf(intent), null, limits, EMPTY_NAVIGATION_USAGE);
    return buildTravel(intent, state, status, stopReason);
  }

  function offlineExplore(
    request: MinecraftExploreRequest,
    intent: FrozenExploreIntent,
    status: MinecraftExploreStatus,
    stopReason: string
  ): MinecraftExploreResult {
    let limits = DEFAULT_NAVIGATION_LIMITS;
    try {
      limits = resolveNavigationLimits(request.budget);
    } catch {
      // Validation reports the bad budget separately.
    }
    const state = blankState(intentKeyOf(intent), null, limits, EMPTY_NAVIGATION_USAGE);
    return buildExplore(intent, state, status, stopReason);
  }

  function blankState(
    intentKey: string,
    scope: MinecraftNavigationScope | null,
    limits: MinecraftNavigationLimits,
    used: MinecraftNavigationUsage
  ): RunState {
    return {
      intentKey,
      scope,
      limits,
      used,
      runStartedAt: now(),
      trace: [],
      segments: [],
      actions: [],
      captureIds: [],
      searchRuns: [],
      diagnostics: [],
      lastMeasure: null,
      startPose: null,
      changedCells: 0,
      changedSections: 0,
      lastSighting: null,
      lastFrontier: null,
      frontierBoundaries: [],
      pendingFrontier: null,
      displacementUnknown: false,
      lastIngestedCaptureId: null,
      feetTargetOffsetChecked: false,
    };
  }

  function activeGuard(): boolean {
    if (active === null) return false;
    busyRejections += 1;
    return true;
  }

  function stopFromSearch(
    result: MinecraftRouteSearchResult
  ): { readonly status: MinecraftTravelStatus | MinecraftExploreStatus; readonly reason: string } {
    switch (result.status) {
      case "INSUFFICIENT_EVIDENCE":
        return { status: "INSUFFICIENT_EVIDENCE", reason: "insufficient_evidence" };
      case "NO_PATH_IN_MEMORY":
        return { status: "NO_PATH", reason: "no_path_geometry" };
      case "UNSUPPORTED":
        return { status: "BLOCKED", reason: "unsupported_route" };
      case "BUDGET_EXHAUSTED":
        return { status: "BUDGET_EXHAUSTED", reason: "search_budget" };
      case "CANCELLED":
        return { status: "CANCELLED", reason: "cancelled" };
      case "INVALIDATED":
        return { status: "NO_PATH", reason: "invalidated" };
      case "FOUND":
        return { status: "PARTIAL", reason: "unexpected_found" };
    }
  }

  async function runLoop(
    state: RunState,
    intent: FrozenTravelIntent | FrozenExploreIntent,
    controller: AbortController
  ): Promise<void> {
    const signal = controller.signal;
    let segmentIndex = 0;
    for (;;) {
      if (signal.aborted) {
        throw new NavigationStop("cancelled", active?.reason ?? "cancelled");
      }
      if (state.scope !== null && scopeChanged(state.scope)) {
        throw new NavigationStop("scope_changed", "scope_changed");
      }
      if (unresolved !== null) {
        throw new NavigationStop("blocked", "unknown_recovery_required");
      }
      let measured = measureNow();
      if (measured === null) {
        throw new NavigationStop("unavailable", "measure_unavailable");
      }
      if (state.lastIngestedCaptureId !== measured.snapshot.captureId) {
        await ingest(state, measured.snapshot);
        // Ingest is async: a cancellation, environment change or body movement
        // during it must not let an older measurement report ARRIVED/EXPLORED.
        // Re-check scope/signal and take a fresh measurement before completion.
        assertScopeAndSignal(state, signal);
        const refreshed = measureNow();
        if (refreshed === null) {
          throw new NavigationStop("unavailable", "measure_unavailable");
        }
        measured = refreshed;
      }
      state.lastMeasure = measured.measure;
      if (state.startPose === null) {
        state.startPose = measured.measure.feet;
        state.trace.push(copyVec(measured.measure.feet!));
      }
      const feet = measured.measure.feet!;

      if (intent.kind === "travel") {
        if (arrivalSatisfied(intent, measured.measure)) {
          throw new NavigationStop("arrived", "arrived");
        }
      } else {
        const projection = project(intent.origin, intent.bearing, feet);
        if (projection.lateral > intent.maxLateral + 0.05) {
          throw new NavigationStop("stopped", "lateral_drift");
        }
        if (
          intent.maxDescent !== null &&
          intent.origin.y - feet.y > intent.maxDescent
        ) {
          throw new NavigationStop("stopped", "descent_limit");
        }
        if (
          projection.along >= intent.distance - 0.5 &&
          measured.measure.onGround === true
        ) {
          if (intent.stop.kind === "distance") {
            throw new NavigationStop("stopped", "distance_met");
          }
          // A distance cap met without the requested sighting is a real stop,
          // not "exploration completed".
          throw new NavigationStop("stopped", "distance_limit");
        }
        if (intent.stop.kind === "until-visible") {
          const sighting = findVisibleEntity(
            measured.snapshot,
            intent.stop.target,
            intent.stop.maxDistance ?? 32
          );
          if (sighting !== null) {
            state.lastSighting = sighting;
            throw new NavigationStop("explored", "until_visible");
          }
        }
      }

      const budgetField = budgetProblem(state);
      if (budgetField !== null) {
        throw new NavigationStop(
          budgetField === "maxWallTimeMs" ? "timeout" : "budget",
          budgetField
        );
      }

      let searchTarget: MinecraftNavigationVec3;
      let searchArrival: {
        kind: "exact" | "near";
        radius?: number;
        coordinates?: "continuous" | "cell";
      };
      let goalMetric: "3d" | "horizontal";
      let corridor:
        | {
            readonly origin: MinecraftNavigationVec3;
            readonly bearing: { readonly x: number; readonly z: number };
            readonly maxLateral: number;
          }
        | undefined;
      if (intent.kind === "travel") {
        if (
          !state.feetTargetOffsetChecked &&
          intent.target.kind === "feet" &&
          intent.arrival.kind === "exact"
        ) {
          state.feetTargetOffsetChecked = true;
          if (
            !isIntegralOffset(intent.target.position.x, feet.x) ||
            !isIntegralOffset(intent.target.position.z, feet.z)
          ) {
            throw new NavigationStop(
              "blocked",
              "unsupported_continuous_feet_target"
            );
          }
        }
        const planned = travelSearchTarget(intent, feet);
        searchTarget = planned.target;
        searchArrival = planned.arrival;
        goalMetric = planned.goalMetric;
        corridor = undefined;
      } else {
        const projection = project(intent.origin, intent.bearing, feet);
        if (state.pendingFrontier !== null) {
          searchTarget = state.pendingFrontier;
          state.pendingFrontier = null;
        } else {
          const reach = Math.min(
            intent.distance,
            Math.max(0, projection.along) + MAX_SEGMENT_DISTANCE
          );
          searchTarget = vec(
            intent.bearing.x === 0 ? feet.x : intent.origin.x + intent.bearing.x * reach,
            feet.y,
            intent.bearing.z === 0 ? feet.z : intent.origin.z + intent.bearing.z * reach
          );
        }
        searchArrival = { kind: "near", radius: 0.75, coordinates: "continuous" };
        goalMetric = "3d";
        corridor = Object.freeze({
          origin: intent.origin,
          bearing: intent.bearing,
          maxLateral: intent.maxLateral,
        });
      }

      const search = await searchOnce(
        state,
        intent,
        searchTarget,
        searchArrival,
        goalMetric,
        corridor,
        signal
      );
      assertDispatchAllowed(state, signal);
      const afterSearchBudget = budgetProblem(state);
      if (afterSearchBudget !== null) {
        throw new NavigationStop(
          afterSearchBudget === "maxWallTimeMs" ? "timeout" : "budget",
          afterSearchBudget
        );
      }

      if (search.status === "INVALIDATED") {
        state.diagnostics.push("search candidate was invalidated; bounded re-search");
        charge(state, { replans: 1 });
        if (state.used.replans > state.limits.maxReplans) {
          throw new NavigationStop("budget", "maxReplans");
        }
        continue;
      }
      const executableTransitions =
        search.status === "FOUND"
          ? search.transitions
          : search.prefix?.transitions ?? [];
      if (executableTransitions.length === 0) {
        if (intent.kind === "explore") {
          const failure = await handleExploreNoPath(state, intent, signal);
          if (failure !== null) throw new NavigationStop(failure.status, failure.reason);
          continue;
        }
        const failure = stopFromSearch(search);
        throw new NavigationStop(failure.status, failure.reason);
      }
      const firstTransition = executableTransitions[0]!;
      const remainingDistance = Math.max(
        0,
        state.limits.maxDistance - state.used.distance
      );
      const firstLength = horizontalDistance(
        firstTransition.from,
        firstTransition.to
      );
      if (remainingDistance + 1e-9 < firstLength) {
        throw new NavigationStop("budget", "maxDistance");
      }
      const plan = planSegment(
        { transitions: executableTransitions },
        feet,
        Math.min(MAX_SEGMENT_DISTANCE, remainingDistance)
      );
      if (plan === null) {
        const unsupported = segmentUnsupportedReason(firstTransition);
        if (unsupported !== null) {
          throw new NavigationStop("blocked", `unsupported_segment:${unsupported}`);
        }
        charge(state, { replans: 1 });
        if (state.used.replans > state.limits.maxReplans) {
          throw new NavigationStop("budget", "maxReplans");
        }
        continue;
      }
      const verification = await verifyPlan(state, plan, feet, signal);
      if (!verification.ok) {
        state.diagnostics.push(`route invalidated: ${verification.detail}`);
        charge(state, { replans: 1 });
        if (state.used.replans > state.limits.maxReplans) {
          throw new NavigationStop("budget", "maxReplans");
        }
        state.lastMeasure = measured.measure;
        continue;
      }
      if (search.status !== "FOUND") {
        charge(state, { replans: 1 });
      }
      const execution = await executePlan(
        state,
        plan,
        feet,
        signal,
        segmentIndex
      );
      segmentIndex += 1;
      if (execution.stopReason !== null) {
        if (execution.stopReason === "cancelled") {
          throw new NavigationStop("cancelled", "cancelled");
        }
        throw new NavigationStop("blocked", execution.stopReason);
      }
      if (execution.measure !== null) {
        state.lastMeasure = execution.measure;
      }
    }
  }

  async function handleExploreNoPath(
    state: RunState,
    intent: FrozenExploreIntent,
    signal: AbortSignal
  ): Promise<{ readonly status: string; readonly reason: string } | null> {
    if (intent.frontierPolicy === "stop") {
      return { status: "insufficient_evidence", reason: "unknown_boundary" };
    }
    if (state.used.frontierProbes >= state.limits.maxFrontierProbes) {
      return { status: "budget", reason: "maxFrontierProbes" };
    }
    const feet = state.lastMeasure?.feet;
    if (feet === null || feet === undefined) {
      return { status: "unavailable", reason: "measure_unavailable" };
    }
    const result: MinecraftRouteFrontierResult = await spatial.probeRouteFrontier({
      dim: state.scope?.dimension ?? body.readEnvironmentIdentity().dimension,
      origin: intent.origin,
      bearing: intent.bearing,
      maxLateral: intent.maxLateral,
      maxAlong: intent.distance,
      anchorY: intent.origin.y,
      from: feet,
      shapeProvider: rules.shapeProvider,
      maxColumns: 128,
      maxCells: 4096,
      maxPrepareSections: Math.max(
        0,
        Math.min(16, state.limits.maxSections - state.used.sectionsPrepared)
      ),
      signal,
      clock: now,
    });
    charge(state, {
      frontierProbes: 1,
      sectionsPrepared: Math.max(
        0,
        (result.preparation?.prepared ?? 0) -
          (result.preparation?.alreadyResident ?? 0)
      ),
    });
    state.lastFrontier = result.frontier;
    state.frontierBoundaries.push(result.reason);
    if (result.frontier === null) {
      return { status: "insufficient_evidence", reason: "unknown_boundary" };
    }
    if (horizontalDistance(feet, result.frontier.feet) < 0.5) {
      return { status: "insufficient_evidence", reason: "unknown_boundary" };
    }
    state.pendingFrontier = result.frontier.feet;
    return null;
  }

  async function runTravel(request: MinecraftTravelRequest): Promise<MinecraftTravelResult> {
    const intent = normalizeTravel(request);
    if (typeof intent === "string") {
      const fallback: FrozenTravelIntent = Object.freeze({
        kind: "travel",
        delegationId:
          typeof request?.delegationId === "string" ? request.delegationId : "",
        target: Object.freeze({
          kind: "feet",
          position: vec(0, 0, 0),
        }),
        arrival: Object.freeze({ kind: "exact" }),
        allowedModes: DEFAULT_TRAVEL_MODES,
        targetSource: null,
      });
      const result = offlineResult(request, fallback, "FAILED", "invalid_request");
      return Object.freeze({
        ...result,
        diagnostics: Object.freeze([...result.diagnostics, intent]),
        summary: `travel_to FAILED (invalid_request): ${intent}`,
      });
    }
    if (request.signal?.aborted) {
      return offlineResult(request, intent, "CANCELLED", "cancelled");
    }
    if (unresolved !== null) {
      return offlineResult(request, intent, "BLOCKED", "unknown_recovery_required");
    }
    const intentKey = intentKeyOf(intent);
    const continuation = request.continuation;
    const prepared = prepareContinuation(
      "travel",
      intent.delegationId,
      continuation,
      intentKey,
      request.budget
    );
    if (!prepared.ok) {
      return offlineResult(request, intent, "FAILED", prepared.reason);
    }
    if (activeGuard()) {
      const state = blankState(intentKey, null, prepared.limits, EMPTY_NAVIGATION_USAGE);
      return buildTravel(intent, state, "BUSY", "busy");
    }
    const controller = new AbortController();
    const externalAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort("cancelled");
      }
    };
    request.signal?.addEventListener("abort", externalAbort, { once: true });
    active = {
      delegationId: intent.delegationId,
      controller,
      reason: "cancelled",
    };
    const state = blankState(intentKey, null, prepared.limits, prepared.used);
    state.feetTargetOffsetChecked = request.continuation !== undefined;
    let status: MinecraftTravelStatus = "FAILED";
    let stopReason = "failed";
    let continuationScopeMismatch = false;
    try {
      try {
        const frozen = freezeScope();
        if (frozen.scope === null) {
          throw new NavigationStop("unavailable", frozen.problem ?? "unavailable");
        }
        state.scope = frozen.scope;
        if (
          prepared.scope !== null &&
          !sameNavigationScope(prepared.scope, state.scope)
        ) {
          continuationScopeMismatch = true;
          throw new NavigationStop("scope_changed", "continuation_scope_changed");
        }
        await runLoop(state, intent, controller);
        status = "FAILED";
        stopReason = "loop_ended";
      } catch (error) {
        if (error instanceof NavigationStop) {
          if (error.status === "arrived") {
            status = "ARRIVED";
          } else if (error.status === "unavailable") {
            status = "UNAVAILABLE";
          } else if (error.status === "timeout") {
            status = "TIMEOUT";
          } else if (error.status === "budget") {
            status = "BUDGET_EXHAUSTED";
          } else if (error.status === "cancelled") {
            status = "CANCELLED";
          } else if (error.status === "scope_changed") {
            status = "FAILED";
          } else if (error.status === "blocked") {
            status = travelBlockedStatus(error.reason);
          } else if (
            error.status === "insufficient_evidence" ||
            error.status === "INSUFFICIENT_EVIDENCE"
          ) {
            status = "INSUFFICIENT_EVIDENCE";
          } else if (error.status === "NO_PATH") {
            status = "NO_PATH";
          } else if (error.status === "BLOCKED") {
            status = "BLOCKED";
          } else if (error.status === "BUDGET_EXHAUSTED") {
            status = "BUDGET_EXHAUSTED";
          } else if (error.status === "CANCELLED") {
            status = "CANCELLED";
          } else {
            status = "PARTIAL";
          }
          stopReason = error.reason;
          if (error.status === "cancelled") cancelledDelegations += 1;
        } else {
          state.diagnostics.push(`navigation failed: ${String(error)}`);
          status = "FAILED";
          stopReason = "unexpected_error";
        }
      }
      if (status !== "ARRIVED" && status !== "UNAVAILABLE" && status !== "BUSY") {
        const final = measureNow();
        if (final !== null) state.lastMeasure = final.measure;
      }
    } finally {
      request.signal?.removeEventListener("abort", externalAbort);
      active = null;
      const completed = status === "ARRIVED";
      if (completed) completedDelegations += 1;
      if (!continuationScopeMismatch) {
        retain(recordOf(intent, state, completed));
      }
    }
    return buildTravel(intent, state, status, stopReason);
  }

  function travelBlockedStatus(reason: string): MinecraftTravelStatus {
    if (
      reason === "insufficient_evidence" ||
      reason === "unknown_boundary" ||
      reason === "target_not_observed"
    ) {
      return "INSUFFICIENT_EVIDENCE";
    }
    return "BLOCKED";
  }

  function fallbackExploreIntent(delegationId: string): FrozenExploreIntent {
    return Object.freeze({
      kind: "explore",
      delegationId,
      direction: "N",
      bearing: Object.freeze({ x: 0, z: -1 }),
      origin: vec(0, 0, 0),
      distance: 1,
      maxLateral: 0,
      maxDescent: 8,
      stop: Object.freeze({ kind: "distance" }),
      allowedModes: DEFAULT_TRAVEL_MODES,
      frontierPolicy: "probe",
    });
  }

  async function runExplore(request: MinecraftExploreRequest): Promise<MinecraftExploreResult> {
    const continuationRecord =
      request.continuation === undefined
        ? undefined
        : records.get(request.continuation.delegationId);
    if (request.signal?.aborted) {
      const intent = normalizeExplore(
        request,
        request.origin ??
          continuationRecord?.exploreOrigin ??
          vec(0, 0, 0)
      );
      return offlineExplore(
        request,
        typeof intent === "string"
          ? fallbackExploreIntent(request.delegationId)
          : intent,
        "CANCELLED",
        "cancelled"
      );
    }
    const start = measureNow();
    const intent = normalizeExplore(
      request,
      request.origin ??
        continuationRecord?.exploreOrigin ??
        start?.measure.feet ??
        null
    );
    if (typeof intent === "string") {
      const fallback = fallbackExploreIntent(
        typeof request?.delegationId === "string" ? request.delegationId : ""
      );
      const result = offlineExplore(request, fallback, "FAILED", "invalid_request");
      return Object.freeze({
        ...result,
        diagnostics: Object.freeze([...result.diagnostics, intent]),
        summary: `explore_toward FAILED (invalid_request): ${intent}`,
      });
    }
    if (unresolved !== null) {
      return offlineExplore(request, intent, "BLOCKED", "unknown_recovery_required");
    }
    if (request.origin !== undefined && start !== null) {
      const drift = distance3d(request.origin, start.measure.feet!);
      if (drift > 0.05 && request.continuation === undefined) {
        return offlineExplore(request, intent, "FAILED", "intent_mismatch");
      }
    }
    const intentKey = intentKeyOf(intent);
    if (activeGuard()) {
      let limits = DEFAULT_NAVIGATION_LIMITS;
      try {
        limits = resolveNavigationLimits(request.budget);
      } catch {
        // The busy result reports defaults; validation of a new request is
        // performed only when no delegation is active.
      }
      return buildExplore(
        intent,
        blankState(intentKey, null, limits, EMPTY_NAVIGATION_USAGE),
        "BUSY",
        "busy"
      );
    }
    const prepared = prepareContinuation(
      "explore",
      intent.delegationId,
      request.continuation,
      intentKey,
      request.budget
    );
    if (!prepared.ok) {
      return offlineExplore(request, intent, "FAILED", prepared.reason);
    }
    const controller = new AbortController();
    const externalAbort = () => {
      if (!controller.signal.aborted) controller.abort("cancelled");
    };
    request.signal?.addEventListener("abort", externalAbort, { once: true });
    active = {
      delegationId: intent.delegationId,
      controller,
      reason: "cancelled",
    };
    const state = blankState(intentKey, null, prepared.limits, prepared.used);
    let status: MinecraftExploreStatus = "FAILED";
    let stopReason = "failed";
    let continuationScopeMismatch = false;
    try {
      try {
        const frozen = freezeScope();
        if (frozen.scope === null) {
          throw new NavigationStop("unavailable", frozen.problem ?? "unavailable");
        }
        state.scope = frozen.scope;
        if (
          prepared.scope !== null &&
          !sameNavigationScope(prepared.scope, state.scope)
        ) {
          continuationScopeMismatch = true;
          throw new NavigationStop("scope_changed", "continuation_scope_changed");
        }
        await runLoop(state, intent, controller);
        status = "STOPPED";
        stopReason = "loop_ended";
      } catch (error) {
        if (error instanceof NavigationStop) {
          if (error.status === "explored") {
            status = "EXPLORED";
          } else if (error.status === "unavailable") {
            status = "UNAVAILABLE";
          } else if (error.status === "timeout") {
            status = "TIMEOUT";
          } else if (error.status === "budget") {
            status = "BUDGET_EXHAUSTED";
          } else if (error.status === "cancelled") {
            status = "CANCELLED";
          } else if (error.status === "scope_changed") {
            status = "FAILED";
          } else if (error.status === "insufficient_evidence") {
            status = "INSUFFICIENT_EVIDENCE";
          } else if (error.status === "stopped") {
            status = stopStatusExplore(error.reason);
          } else if (error.status === "blocked") {
            status = "BLOCKED";
          } else {
            status = "STOPPED";
          }
          stopReason = error.reason;
          if (error.status === "cancelled") cancelledDelegations += 1;
        } else {
          state.diagnostics.push(`navigation failed: ${String(error)}`);
          status = "FAILED";
          stopReason = "unexpected_error";
        }
      }
      if (status !== "EXPLORED" && status !== "UNAVAILABLE" && status !== "BUSY") {
        const final = measureNow();
        if (final !== null) state.lastMeasure = final.measure;
      }
    } finally {
      request.signal?.removeEventListener("abort", externalAbort);
      active = null;
      const completed = status === "EXPLORED";
      if (completed) completedDelegations += 1;
      if (!continuationScopeMismatch) {
        retain(recordOf(intent, state, completed));
      }
    }
    return buildExplore(intent, state, status, stopReason);
  }

  return Object.freeze({
    travelTo: runTravel,
    exploreToward: runExplore,
    cancel,
    acknowledgeUnknownAction,
    readDiagnostics,
  });
}
