/**
 * B09 spatial navigation seam.
 *
 * Every entry runs on the owner's existing `VoxelMap` and `WorkingSetManager`.
 * The caller never receives the map, a Section, a typed array or the manager.
 * Section leases are released on success, error, cancellation and timeout, and
 * every returned route/verdict is a detached immutable DTO.
 */

import {
  blockToSection,
  evaluateLandTransition,
  evaluateWalkTo,
  resolveLandLimits,
  searchLandRouteAsync,
  type LandSectionDependency,
  type LandTransitionEvaluation,
  type LandTransitionQuery,
  type NeighborRead,
  type SectionKey,
  type StepEvaluation,
  type StepQuery,
} from "curio-minecraft-3d-memory";

import {
  prepareSections,
  releaseLeases,
  type ResidencyPreparation,
  type SectionKeyWithKey,
  type SpatialReadRuntime,
} from "./read.ts";
import { MinecraftSpatialError } from "./types.ts";
import type {
  MinecraftRouteArrival,
  MinecraftRouteBoundary,
  MinecraftRouteDependency,
  MinecraftRouteFrontierCandidate,
  MinecraftRouteFrontierRequest,
  MinecraftRouteFrontierResult,
  MinecraftRouteHazard,
  MinecraftRouteMovementKind,
  MinecraftRoutePreparation,
  MinecraftRoutePrefix,
  MinecraftRouteSearchRequest,
  MinecraftRouteSearchResult,
  MinecraftRouteSearchStatus,
  MinecraftRouteSearchStats,
  MinecraftRouteSectionKey,
  MinecraftRouteTransition,
  MinecraftRouteTransitionReason,
  MinecraftRouteTransitionRequest,
  MinecraftRouteTransitionStatus,
  MinecraftRouteTransitionVerdict,
  MinecraftRouteVec3,
} from "./navigation-types.ts";

const DEFAULT_MAX_PREPARE_SECTIONS = 32;
const DEFAULT_FRONTIER_COLUMNS = 128;
const DEFAULT_FRONTIER_CELLS = 4096;
const FRONTIER_FOOT_RANGE = 16;

function requireFinite(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new MinecraftSpatialError(
      "invalid_request",
      `${field} must be a finite number`
    );
  }
  return value;
}

function requirePoint(value: unknown, field: string): MinecraftRouteVec3 {
  if (value === null || typeof value !== "object") {
    throw new MinecraftSpatialError(
      "invalid_request",
      `${field} must be a point with finite x, y and z`
    );
  }
  const point = value as Record<string, unknown>;
  return Object.freeze({
    x: requireFinite(point.x, `${field}.x`),
    y: requireFinite(point.y, `${field}.y`),
    z: requireFinite(point.z, `${field}.z`),
  });
}

function requireDim(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new MinecraftSpatialError(
      "invalid_request",
      "dim must be a non-empty dimension id"
    );
  }
  return value;
}

function requireSafeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new MinecraftSpatialError(
      "invalid_request",
      `${field} must be a safe integer`
    );
  }
  return value as number;
}

function requireNonNegativeInteger(value: unknown, field: string): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 0
  ) {
    throw new MinecraftSpatialError(
      "invalid_request",
      `${field} must be a non-negative safe integer`
    );
  }
  return value as number;
}

function frozenPoint(point: MinecraftRouteVec3): MinecraftRouteVec3 {
  return Object.freeze({ x: point.x, y: point.y, z: point.z });
}

function sectionId(key: MinecraftRouteSectionKey): string {
  return `${key.dim}|${key.cx},${key.cz},${key.sy}`;
}

function toBackendKey(
  worldId: string,
  key: MinecraftRouteSectionKey
): SectionKeyWithKey {
  const section: SectionKey = {
    worldId,
    dim: key.dim,
    cx: key.cx,
    cz: key.cz,
    sy: key.sy,
  };
  return { key: section, id: sectionId(key) };
}

function sectionKeyOf(
  dim: string,
  x: number,
  y: number,
  z: number
): MinecraftRouteSectionKey {
  const { cx, cz, sy } = blockToSection(x, y, z);
  return Object.freeze({ dim, cx, cz, sy });
}

function preparationOf(
  preparation: ResidencyPreparation,
  requested: number
): MinecraftRoutePreparation {
  return Object.freeze({
    requested,
    prepared: preparation.resident.size,
    alreadyResident: preparation.alreadyResident,
    noRecord: preparation.absent.size,
    notReady: preparation.loading.size,
    evicted: preparation.evicted,
    failed: preparation.unreadable.size > 0,
    capacity: null,
  });
}

const EMPTY_PREPARATION: MinecraftRoutePreparation = Object.freeze({
  requested: 0,
  prepared: 0,
  alreadyResident: 0,
  noRecord: 0,
  notReady: 0,
  evicted: 0,
  failed: false,
  capacity: null,
});

function mapArrival(
  request: MinecraftRouteSearchRequest
): MinecraftRouteArrival {
  const arrival = request.arrival;
  if (arrival === undefined) {
    return Object.freeze({ kind: "exact" });
  }
  if (arrival.kind === "exact") {
    return Object.freeze({ kind: "exact" });
  }
  if (arrival.radius === undefined) {
    throw new MinecraftSpatialError(
      "invalid_request",
      "arrival.radius is required for a near arrival"
    );
  }
  const radius = requireFinite(arrival.radius, "arrival.radius");
  if (radius < 0) {
    throw new MinecraftSpatialError(
      "invalid_request",
      "arrival.radius must be non-negative"
    );
  }
  return Object.freeze({
    kind: "near",
    radius,
    coordinates: arrival.coordinates ?? "continuous",
  });
}

function mapHazard(hazard: {
  readonly kind: string;
  readonly pos: { readonly x: number; readonly y: number; readonly z: number };
  readonly basis: "observed" | "derived";
  readonly detail: string;
}): MinecraftRouteHazard {
  return Object.freeze({
    kind: hazard.kind,
    pos: frozenPoint(hazard.pos),
    basis: hazard.basis,
    detail: hazard.detail,
  });
}

function mapTransition(transition: {
  readonly kind: MinecraftRouteMovementKind;
  readonly from: MinecraftRouteVec3;
  readonly to: MinecraftRouteVec3;
  readonly cost: number;
  readonly hazards: readonly {
    readonly kind: string;
    readonly pos: MinecraftRouteVec3;
    readonly basis: "observed" | "derived";
    readonly detail: string;
  }[];
}): MinecraftRouteTransition {
  return Object.freeze({
    kind: transition.kind,
    from: frozenPoint(transition.from),
    to: frozenPoint(transition.to),
    cost: transition.cost,
    hazards: Object.freeze(transition.hazards.map(mapHazard)),
  });
}

function mapBoundary(boundary: {
  readonly from: MinecraftRouteVec3;
  readonly to: MinecraftRouteVec3;
  readonly status: string;
  readonly reason: string;
  readonly supportColumn?:
    | { readonly minY: number; readonly maxY: number }
    | undefined;
}): MinecraftRouteBoundary {
  return Object.freeze({
    from: frozenPoint(boundary.from),
    to: frozenPoint(boundary.to),
    status: boundary.status as MinecraftRouteBoundary["status"],
    reason: boundary.reason,
    supportColumn:
      boundary.supportColumn === undefined
        ? undefined
        : Object.freeze({
            minY: boundary.supportColumn.minY,
            maxY: boundary.supportColumn.maxY,
          }),
  });
}

function mapPrefix(prefix: {
  readonly endpoint: MinecraftRouteVec3;
  readonly points: readonly MinecraftRouteVec3[];
  readonly transitions: readonly {
    readonly kind: MinecraftRouteMovementKind;
    readonly from: MinecraftRouteVec3;
    readonly to: MinecraftRouteVec3;
    readonly cost: number;
    readonly hazards: readonly {
      readonly kind: string;
      readonly pos: MinecraftRouteVec3;
      readonly basis: "observed" | "derived";
      readonly detail: string;
    }[];
  }[];
  readonly distanceToTarget: number;
  readonly atTarget: boolean;
  readonly atStart: boolean;
  readonly knownBlockerAhead?: {
    readonly from: MinecraftRouteVec3;
    readonly to: MinecraftRouteVec3;
    readonly status: string;
    readonly reason: string;
    readonly supportColumn?:
      | { readonly minY: number; readonly maxY: number }
      | undefined;
  };
}): MinecraftRoutePrefix {
  return Object.freeze({
    endpoint: frozenPoint(prefix.endpoint),
    points: Object.freeze(prefix.points.map(frozenPoint)),
    transitions: Object.freeze(prefix.transitions.map(mapTransition)),
    distanceToTarget: prefix.distanceToTarget,
    atTarget: prefix.atTarget,
    atStart: prefix.atStart,
    knownBlockerAhead:
      prefix.knownBlockerAhead === undefined
        ? undefined
        : mapBoundary(prefix.knownBlockerAhead),
  });
}

function mapStats(stats: {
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
}): MinecraftRouteSearchStats {
  return Object.freeze({
    nodesReached: stats.nodesReached,
    nodesExpanded: stats.nodesExpanded,
    edgesEvaluated: stats.edgesEvaluated,
    surfaceReads: stats.surfaceReads,
    sectionsRead: stats.sectionsRead,
    staleReads: stats.staleReads,
    corridorSkipped: stats.corridorSkipped,
    boundariesTruncated: stats.boundariesTruncated,
    durationMs: stats.durationMs,
    yieldCount: stats.yieldCount,
    maxSyncSliceMs: stats.maxSyncSliceMs,
  });
}

function mapDependency(
  dependency: LandSectionDependency
): MinecraftRouteDependency {
  return Object.freeze({
    section: Object.freeze({
      dim: dependency.key.dim,
      cx: dependency.key.cx,
      cz: dependency.key.cz,
      sy: dependency.key.sy,
    }),
    revision: dependency.revision,
    residency: dependency.residency,
    generation: dependency.generation,
    validUntil: dependency.validUntil,
  });
}

function mapStepDependency(dependency: {
  readonly key: SectionKey;
  readonly revision: number;
}): MinecraftRouteDependency {
  return Object.freeze({
    section: Object.freeze({
      dim: dependency.key.dim,
      cx: dependency.key.cx,
      cz: dependency.key.cz,
      sy: dependency.key.sy,
    }),
    revision: dependency.revision,
    residency: "resident",
    generation: 0,
    validUntil: Number.POSITIVE_INFINITY,
  });
}

function mapStepEvaluation(
  evaluation: StepEvaluation,
  preparation: MinecraftRoutePreparation | null
): MinecraftRouteTransitionVerdict {
  const reasons: MinecraftRouteTransitionReason[] = [];
  if (evaluation.problem !== undefined) {
    reasons.push(
      Object.freeze({
        kind: evaluation.problem.kind,
        detail: evaluation.problem.detail ?? evaluation.reason ?? evaluation.problem.kind,
        cells: Object.freeze(evaluation.problem.cells.map(frozenPoint)),
      })
    );
  } else if (evaluation.reason !== undefined) {
    reasons.push(
      Object.freeze({
        kind: evaluation.status.toLowerCase(),
        detail: evaluation.reason,
        cells: Object.freeze([] as MinecraftRouteVec3[]),
      })
    );
  }
  return Object.freeze({
    status: evaluation.status as MinecraftRouteTransitionStatus,
    assurance: "geometry_only",
    executable: false,
    kind: "walk",
    from: frozenPoint(evaluation.from),
    to: frozenPoint(evaluation.to),
    reasons: Object.freeze(reasons),
    hazards: Object.freeze((evaluation.hazards ?? []).map(mapHazard)),
    dependencies: Object.freeze(evaluation.dependencies.map(mapStepDependency)),
    validUntil: evaluation.validUntil,
    evaluatedAt: evaluation.computedAt,
    preparation,
  });
}

function mapLandEvaluation(
  evaluation: LandTransitionEvaluation,
  preparation: MinecraftRoutePreparation | null
): MinecraftRouteTransitionVerdict {
  return Object.freeze({
    status: evaluation.status as MinecraftRouteTransitionStatus,
    assurance: "geometry_only",
    executable: false,
    kind: evaluation.kind,
    from: frozenPoint(evaluation.from),
    to: frozenPoint(evaluation.to),
    reasons: Object.freeze(
      evaluation.reasons.map((reason) =>
        Object.freeze({
          kind: reason.kind,
          detail: reason.detail,
          cells: Object.freeze(reason.cells.map(frozenPoint)),
        })
      )
    ),
    hazards: Object.freeze(evaluation.hazards.map(mapHazard)),
    dependencies: Object.freeze(evaluation.dependencies.map(mapDependency)),
    validUntil: evaluation.validUntil,
    evaluatedAt: evaluation.computedAt,
    preparation,
  });
}

function sectionsAround(
  dim: string,
  from: MinecraftRouteVec3,
  to: MinecraftRouteVec3,
  limit: number
): MinecraftRouteSectionKey[] {
  const keys = new Map<string, MinecraftRouteSectionKey>();
  for (const point of [from, to]) {
    const minX = Math.floor(point.x);
    const minZ = Math.floor(point.z);
    const minY = Math.floor(point.y) - 2;
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        for (let dy = 0; dy <= 4; dy += 1) {
          const key = sectionKeyOf(
            dim,
            minX + dx,
            minY + dy,
            minZ + dz
          );
          keys.set(sectionId(key), key);
          if (keys.size >= limit) return [...keys.values()];
        }
      }
    }
  }
  return [...keys.values()];
}

async function withPreparedSections<T>(
  runtime: SpatialReadRuntime,
  keys: readonly MinecraftRouteSectionKey[],
  signal: AbortSignal | undefined,
  operation: (preparation: MinecraftRoutePreparation) => Promise<T>
): Promise<T> {
  if (keys.length === 0) {
    return operation(EMPTY_PREPARATION);
  }
  const entries = keys.map((key) => toBackendKey(runtime.map.worldId, key));
  const preparation = await prepareSections(runtime, entries, signal);
  try {
    return await operation(preparationOf(preparation, entries.length));
  } finally {
    releaseLeases(runtime, preparation.leaseTokens);
  }
}

/** Runs one bounded current-geometry candidate search, then at most one retry. */
export async function searchRouteCandidate(
  runtime: SpatialReadRuntime,
  request: MinecraftRouteSearchRequest
): Promise<MinecraftRouteSearchResult> {
  const dim = requireDim(request.dim);
  const target = requirePoint(request.target, "target");
  const body = request.body;
  if (body === null || typeof body !== "object") {
    throw new MinecraftSpatialError("invalid_request", "body is required");
  }
  const bodyFeet = requirePoint(body.feet, "body.feet");
  requireFinite(body.width, "body.width");
  requireFinite(body.height, "body.height");
  if (body.pose !== "standing") {
    throw new MinecraftSpatialError(
      "invalid_request",
      "body.pose must be standing"
    );
  }
  const arrival = mapArrival(request);
  const landArrival =
    arrival.kind === "exact"
      ? ({ kind: "exact" } as const)
      : ({
          kind: "near",
          radius: arrival.radius as number,
          ...(arrival.coordinates === undefined
            ? {}
            : { coordinates: arrival.coordinates }),
        } as const);
  const clock = request.clock ?? Date.now;
  const now = clock();
  const budget = request.budget ?? {};
  const maxPrepareSections =
    budget.maxPrepareSections === undefined
      ? DEFAULT_MAX_PREPARE_SECTIONS
      : requireNonNegativeInteger(
          budget.maxPrepareSections,
          "budget.maxPrepareSections"
        );
  const corridor =
    request.corridor === undefined
      ? undefined
      : (() => {
          const origin = requirePoint(
            request.corridor.origin,
            "corridor.origin"
          );
          const bx = requireFinite(
            request.corridor.bearing.x,
            "corridor.bearing.x"
          );
          const bz = requireFinite(
            request.corridor.bearing.z,
            "corridor.bearing.z"
          );
          if (Math.hypot(bx, bz) === 0) {
            throw new MinecraftSpatialError(
              "invalid_request",
              "corridor.bearing must be non-zero"
            );
          }
          const maxLateral = requireFinite(
            request.corridor.maxLateral,
            "corridor.maxLateral"
          );
          if (maxLateral < 0) {
            throw new MinecraftSpatialError(
              "invalid_request",
              "corridor.maxLateral must be non-negative"
            );
          }
          return Object.freeze({
            origin,
            bearing: Object.freeze({ x: bx, z: bz }),
            maxLateral,
          });
        })();

  const searchRequest = {
    worldId: runtime.map.worldId,
    dim,
    sessionId: runtime.sessionId,
    body: Object.freeze({
      feet: bodyFeet,
      width: body.width,
      height: body.height,
      pose: "standing" as const,
    }),
    to: target,
    arrival: landArrival,
    goalMetric: request.goalMetric ?? "3d",
    rules: request.rules,
    evidenceMode: request.evidenceMode ?? "current",
    ...(request.allowed === undefined ? {} : { allowed: request.allowed }),
    ...(corridor === undefined ? {} : { corridor }),
    ...(budget.maxNodes === undefined ? {} : { maxNodes: budget.maxNodes }),
    ...(budget.maxEdges === undefined ? {} : { maxEdges: budget.maxEdges }),
    ...(budget.maxSurfaceReads === undefined
      ? {}
      : { maxSurfaceReads: budget.maxSurfaceReads }),
    ...(budget.maxSections === undefined
      ? {}
      : { maxSections: budget.maxSections }),
    ...(budget.maxRoutePoints === undefined
      ? {}
      : { maxRoutePoints: budget.maxRoutePoints }),
    ...(budget.maxBoundaries === undefined
      ? {}
      : { maxBoundaries: budget.maxBoundaries }),
    ...(budget.maxSearchMs === undefined
      ? {}
      : { maxSearchMs: budget.maxSearchMs }),
    ...(budget.deadlineMs === undefined
      ? {}
      : { deadlineMs: budget.deadlineMs }),
    signal: request.signal,
    clock,
  };

  let searches = 0;
  const run = async () => {
    searches += 1;
    return searchLandRouteAsync(runtime.map, searchRequest, now);
  };

  let result = await run();
  let preparation: MinecraftRoutePreparation | null = null;
  if (
    result.status !== "FOUND" &&
    result.unavailableSections.length > 0 &&
    maxPrepareSections > 0
  ) {
    const keys = new Map<string, MinecraftRouteSectionKey>();
    for (const section of result.unavailableSections) {
      const key: MinecraftRouteSectionKey = Object.freeze({
        dim: section.dim,
        cx: section.cx,
        cz: section.cz,
        sy: section.sy,
      });
      keys.set(sectionId(key), key);
      if (keys.size >= maxPrepareSections) break;
    }
    const selected = [...keys.values()];
    const entries = selected.map((key) =>
      toBackendKey(runtime.map.worldId, key)
    );
    const prepared = await prepareSections(runtime, entries, request.signal);
    preparation = preparationOf(prepared, entries.length);
    try {
      if (prepared.resident.size > 0) {
        result = await run();
      }
    } finally {
      releaseLeases(runtime, prepared.leaseTokens);
    }
  }

  // A candidate whose first transition rests on stale, expired,
  // foreign-session or unobserved evidence is not a FOUND current route. Later
  // transitions are re-verified by the coordinator before every segment.
  const firstTransition = result.transitions[0];
  let gatedStatus = result.status;
  let gatedReason = result.reason;
  let gatedTransitions = result.transitions;
  let gatedPoints = result.points;
  let gatedPrefix = result.prefix;
  if (result.status === "FOUND" && firstTransition !== undefined) {
    const gate = evidenceGate(
      runtime,
      dim,
      firstTransition.kind,
      bodyFeet,
      firstTransition.to,
      now,
      body.width,
      body.height
    );
    if (gate !== null) {
      gatedStatus = "INSUFFICIENT_EVIDENCE";
      gatedReason = `route evidence is not current: ${gate.reasons[0]?.detail ?? gate.status}`;
      gatedTransitions = [];
      gatedPoints = [result.from];
      gatedPrefix = undefined;
    }
  }

  if (
    gatedStatus !== "FOUND" &&
    gatedStatus !== "CANCELLED" &&
    gatedStatus !== "BUDGET_EXHAUSTED" &&
    result.unavailableSections.length > 0
  ) {
    // A missing saved page makes "no path in memory" incomplete evidence, not
    // a terrain fact. It is never treated as an obstacle or as air.
    gatedStatus = "INSUFFICIENT_EVIDENCE";
    gatedReason = `required sections remain unavailable: ${result.unavailableSections.length}`;
    gatedTransitions = [];
    gatedPoints = [result.from];
    gatedPrefix = undefined;
  }

  const unavailable = result.unavailableSections.map((section) =>
    Object.freeze({
      dim: section.dim,
      cx: section.cx,
      cz: section.cz,
      sy: section.sy,
    })
  );

  return Object.freeze({
    status: gatedStatus as MinecraftRouteSearchStatus,
    assurance: result.assurance,
    evidenceMode: result.evidenceMode,
    executable: false,
    needsRevalidation: true,
    from: frozenPoint(result.from),
    target: frozenPoint(result.target),
    arrival: Object.freeze({ ...result.arrival }),
    goalMetric: result.goalMetric,
    points: Object.freeze(gatedPoints.map(frozenPoint)),
    transitions: Object.freeze(gatedTransitions.map(mapTransition)),
    cost: result.cost,
    boundaries: Object.freeze(result.boundaries.map(mapBoundary)),
    prefix:
      gatedPrefix === undefined ? null : mapPrefix(gatedPrefix),
    corridorLimited: result.corridorLimited === true,
    unavailableSections: Object.freeze(unavailable),
    reason: gatedReason,
    budget: result.budget ?? null,
    evaluatedAt: result.evaluatedAt,
    stats: mapStats(result.stats),
    preparation,
    searches,
  });
}

interface EvidenceGateFailure {
  readonly status: "STALE" | "UNKNOWN" | "INCOMPLETE";
  readonly reasons: readonly MinecraftRouteTransitionReason[];
}

/**
 * Cell-level freshness gate. The backend's walk evaluator does not compare a
 * cell's observation session with the active session, so evidence restored
 * from disk (whose FRESH bit survives a reload) could otherwise prove an OPEN
 * walk. This gate checks every body/support column the transition touches and
 * refuses to let old-session, stale or unobserved evidence become OPEN.
 */
function evidenceGate(
  runtime: SpatialReadRuntime,
  dim: string,
  kind: MinecraftRouteMovementKind,
  from: MinecraftRouteVec3,
  to: MinecraftRouteVec3,
  now: number,
  bodyWidth: number,
  bodyHeight: number
): EvidenceGateFailure | null {
  const horizontal = Math.hypot(to.x - from.x, to.z - from.z);
  // 0.5-block sweep spacing keeps the full 0.6x1.8 footprint bounded while
  // still covering the body edge; one horizontal halo cell covers shape
  // provider neighbour reads.
  const samples = Math.min(32, Math.max(1, Math.ceil(horizontal / 0.5)));
  const halfWidth = Math.max(0, bodyWidth) / 2;
  const minFeetY = Math.min(from.y, to.y);
  const maxFeetY = Math.max(from.y, to.y);
  const verticalTop =
    kind === "jump"
      ? maxFeetY + 1.25 + bodyHeight
      : maxFeetY + bodyHeight;
  const verticalBottom = minFeetY - 1;
  const required = new Map<string, MinecraftRouteVec3>();
  const optional = new Map<string, MinecraftRouteVec3>();
  const makeCell = (x: number, y: number, z: number): MinecraftRouteVec3 =>
    Object.freeze({ x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) });
  for (let index = 0; index <= samples; index += 1) {
    const t = samples === 0 ? 0 : index / samples;
    const x = from.x + (to.x - from.x) * t;
    const z = from.z + (to.z - from.z) * t;
    const minX = Math.floor(x - halfWidth);
    const maxX = Math.floor(x + halfWidth);
    const minZ = Math.floor(z - halfWidth);
    const maxZ = Math.floor(z + halfWidth);
    for (let cx = minX; cx <= maxX; cx += 1) {
      for (let cz = minZ; cz <= maxZ; cz += 1) {
        for (
          let cy = Math.floor(verticalBottom);
          cy <= Math.floor(verticalTop);
          cy += 1
        ) {
          const cell = makeCell(cx, cy, cz);
          required.set(`${cell.x},${cell.y},${cell.z}`, cell);
        }
      }
    }
    // A shape provider may read one cell beyond the body footprint. Observed
    // halo evidence must also be current; an unobserved halo cell is left to
    // the geometry evaluator's own neighbour-gap handling instead of being
    // treated as a required body cell.
    for (let cx = minX - 1; cx <= maxX + 1; cx += 1) {
      for (let cz = minZ - 1; cz <= maxZ + 1; cz += 1) {
        for (
          let cy = Math.floor(verticalBottom);
          cy <= Math.floor(verticalTop);
          cy += 1
        ) {
          const cell = makeCell(cx, cy, cz);
          const key = `${cell.x},${cell.y},${cell.z}`;
          if (!required.has(key)) optional.set(key, cell);
        }
      }
    }
  }
  const staleCells: MinecraftRouteVec3[] = [];
  const unknownCells: MinecraftRouteVec3[] = [];
  for (const cell of required.values()) {
    const view = runtime.map.cellAt(dim, cell.x, cell.y, cell.z);
    if (!view.observed) {
      unknownCells.push(cell);
      continue;
    }
    if (!evidenceFresh(runtime, view.evidence) || view.evidence.validUntil < now) {
      staleCells.push(cell);
    }
  }
  for (const cell of optional.values()) {
    const view = runtime.map.cellAt(dim, cell.x, cell.y, cell.z);
    if (!view.observed) continue;
    if (!evidenceFresh(runtime, view.evidence) || view.evidence.validUntil < now) {
      staleCells.push(cell);
    }
  }
  if (required.size + optional.size > 4096) {
    return Object.freeze({
      status: "INCOMPLETE" as const,
      reasons: Object.freeze([
        Object.freeze({
          kind: "capacity",
          detail: "transition touches more cells than the freshness gate accepts",
          cells: Object.freeze([] as MinecraftRouteVec3[]),
        }),
      ]),
    });
  }
  if (staleCells.length > 0) {
    return Object.freeze({
      status: "STALE" as const,
      reasons: Object.freeze([
        Object.freeze({
          kind: "stale",
          detail:
            "required body/edge evidence is stale, expired or from another observation session",
          cells: Object.freeze(staleCells.slice(0, 8)),
        }),
      ]),
    });
  }
  if (unknownCells.length > 0) {
    return Object.freeze({
      status: "UNKNOWN" as const,
      reasons: Object.freeze([
        Object.freeze({
          kind: "unobserved",
          detail: "required body/edge evidence has not been observed",
          cells: Object.freeze(unknownCells.slice(0, 8)),
        }),
      ]),
    });
  }
  return null;
}

/** Re-verifies one transition against current evidence before execution. */
export async function verifyRouteTransition(
  runtime: SpatialReadRuntime,
  request: MinecraftRouteTransitionRequest
): Promise<MinecraftRouteTransitionVerdict> {
  const dim = requireDim(request.dim);
  const from = requirePoint(request.from, "from");
  const to = requirePoint(request.to, "to");
  if (
    request.kind !== "walk" &&
    request.kind !== "step" &&
    request.kind !== "drop" &&
    request.kind !== "jump" &&
    request.kind !== "ladder"
  ) {
    throw new MinecraftSpatialError(
      "invalid_request",
      "kind must be walk, step, drop, jump or ladder"
    );
  }
  const bodyFeet = requirePoint(request.body.feet, "body.feet");
  const maxPrepareSections =
    request.maxPrepareSections === undefined
      ? 8
      : requireNonNegativeInteger(
          request.maxPrepareSections,
          "maxPrepareSections"
        );
  const now = (request.clock ?? Date.now)();
  const keys = sectionsAround(dim, from, to, maxPrepareSections);

  return withPreparedSections(runtime, keys, request.signal, async (preparation) => {
    request.signal?.throwIfAborted();
    const gate = evidenceGate(
      runtime,
      dim,
      request.kind,
      bodyFeet,
      to,
      now,
      request.body.width,
      request.body.height
    );
    if (gate !== null) {
      return Object.freeze({
        status: gate.status,
        assurance: "geometry_only" as const,
        executable: false as const,
        kind: request.kind,
        from: frozenPoint(from),
        to: frozenPoint(to),
        reasons: gate.reasons,
        hazards: Object.freeze([] as MinecraftRouteHazard[]),
        dependencies: Object.freeze([] as MinecraftRouteDependency[]),
        validUntil: now,
        evaluatedAt: now,
        preparation,
      });
    }
    if (request.kind === "walk") {
      const dx = to.x - from.x;
      const dz = to.z - from.z;
      const direction =
        Math.abs(dx) >= Math.abs(dz)
          ? Object.freeze({
              axis: "x" as const,
              sign: (dx >= 0 ? 1 : -1) as 1 | -1,
            })
          : Object.freeze({
              axis: "z" as const,
              sign: (dz >= 0 ? 1 : -1) as 1 | -1,
            });
      const query: StepQuery = {
        worldId: runtime.map.worldId,
        dim,
        sessionId: runtime.sessionId,
        mode: "walk",
        body: Object.freeze({
          feet: bodyFeet,
          width: request.body.width,
          height: request.body.height,
          pose: "standing" as const,
        }),
        direction,
      };
      const evaluation = evaluateWalkTo(
        runtime.map,
        query,
        to,
        request.rules.shapeProvider,
        now,
        { feetTolerance: 0.05 }
      );
      return mapStepEvaluation(evaluation, preparation);
    }
    const query: LandTransitionQuery = {
      worldId: runtime.map.worldId,
      dim,
      sessionId: runtime.sessionId,
      body: Object.freeze({
        feet: bodyFeet,
        width: request.body.width,
        height: request.body.height,
        pose: "standing" as const,
      }),
      transition: Object.freeze({
        kind: request.kind,
        from,
        to,
      }),
      ...(request.plannedFrom === undefined
        ? {}
        : { plannedFrom: request.plannedFrom }),
    };
    const evaluation = evaluateLandTransition(
      runtime.map,
      query,
      request.rules,
      now,
      resolveLandLimits()
    );
    return mapLandEvaluation(evaluation, preparation);
  });
}

function evidenceFresh(
  runtime: SpatialReadRuntime,
  evidence: {
    readonly freshness: string;
    readonly observation: { readonly sessionId: string };
  }
): boolean {
  if (evidence.freshness === "STALE") return false;
  if (!runtime.staleRestoredEvidence) return true;
  return evidence.observation.sessionId === runtime.sessionId;
}

function neighborRead(
  runtime: SpatialReadRuntime,
  dim: string
): NeighborRead {
  return {
    cell(x: number, y: number, z: number) {
      const pos = Object.freeze({ x, y, z });
      const view = runtime.map.cellAt(dim, x, y, z);
      if (!view.observed) {
        return { pos, kind: "unobserved" as const };
      }
      if (!evidenceFresh(runtime, view.evidence)) {
        return {
          pos,
          kind: "stale" as const,
          reason:
            view.evidence.freshness === "STALE"
              ? view.evidence.staleReason === "expired"
                ? ("expired" as const)
                : ("stale" as const)
              : ("session" as const),
        };
      }
      if (!view.evidence.observation.stateComplete) {
        return { pos, kind: "incomplete" as const };
      }
      return {
        pos,
        kind: "observed" as const,
        state: Object.freeze({
          name: view.evidence.observation.state.name,
          properties: Object.freeze({
            ...view.evidence.observation.state.properties,
          }),
        }),
      };
    },
  };
}

function columnSections(
  dim: string,
  x: number,
  z: number,
  anchorY: number
): MinecraftRouteSectionKey[] {
  const keys = new Map<string, MinecraftRouteSectionKey>();
  for (const y of [
    anchorY + FRONTIER_FOOT_RANGE,
    anchorY + 1,
    anchorY,
    anchorY - 1,
    anchorY - FRONTIER_FOOT_RANGE,
  ]) {
    const key = sectionKeyOf(dim, x, y, z);
    keys.set(sectionId(key), key);
  }
  return [...keys.values()];
}

/**
 * Finds the farthest observed standable cell along the frozen bearing whose
 * four horizontal feet/head neighbours include an unobserved or stale cell.
 * The result is a probe target, never an OPEN passage.
 */
export async function probeRouteFrontier(
  runtime: SpatialReadRuntime,
  request: MinecraftRouteFrontierRequest
): Promise<MinecraftRouteFrontierResult> {
  const dim = requireDim(request.dim);
  const origin = requirePoint(request.origin, "origin");
  const from = requirePoint(request.from, "from");
  const bx = requireFinite(request.bearing.x, "bearing.x");
  const bz = requireFinite(request.bearing.z, "bearing.z");
  const length = Math.hypot(bx, bz);
  if (length === 0) {
    throw new MinecraftSpatialError(
      "invalid_request",
      "bearing must be non-zero"
    );
  }
  const bearing = Object.freeze({ x: bx / length, z: bz / length });
  const side = Object.freeze({ x: -bearing.z, z: bearing.x });
  const maxLateral = requireFinite(request.maxLateral, "maxLateral");
  const maxAlong = requireFinite(request.maxAlong, "maxAlong");
  const anchorY = requireFinite(request.anchorY, "anchorY");
  const maxColumns =
    request.maxColumns === undefined
      ? DEFAULT_FRONTIER_COLUMNS
      : requireNonNegativeInteger(request.maxColumns, "maxColumns");
  const maxCells =
    request.maxCells === undefined
      ? DEFAULT_FRONTIER_CELLS
      : requireNonNegativeInteger(request.maxCells, "maxCells");
  const maxPrepareSections =
    request.maxPrepareSections === undefined
      ? DEFAULT_MAX_PREPARE_SECTIONS
      : requireNonNegativeInteger(
          request.maxPrepareSections,
          "maxPrepareSections"
        );
  if (maxLateral < 0) {
    throw new MinecraftSpatialError(
      "invalid_request",
      "maxLateral must be non-negative"
    );
  }

  const along0 =
    (from.x - origin.x) * bearing.x + (from.z - origin.z) * bearing.z;
  const lateral0 =
    (from.x - origin.x) * side.x + (from.z - origin.z) * side.z;
  const span = Math.floor(maxLateral);
  const lateralOrder = Array.from(
    { length: 2 * span + 1 },
    (_, index) => index - span
  ).sort((a, b) => Math.abs(a - lateral0) - Math.abs(b - lateral0));

  const columns: {
    readonly x: number;
    readonly z: number;
    readonly along: number;
    readonly lateral: number;
  }[] = [];
  let truncated = false;
  for (
    let along = Math.floor(maxAlong);
    along > along0 + 1;
    along -= 1
  ) {
    for (const lateral of lateralOrder) {
      const x = Math.floor(
        origin.x + bearing.x * along + side.x * lateral
      );
      const z = Math.floor(
        origin.z + bearing.z * along + side.z * lateral
      );
      columns.push({ x, z, along, lateral });
      if (columns.length >= maxColumns) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }

  const sectionKeys = new Map<string, MinecraftRouteSectionKey>();
  for (const column of columns) {
    for (const key of columnSections(dim, column.x, column.z, anchorY)) {
      sectionKeys.set(sectionId(key), key);
      if (sectionKeys.size >= maxPrepareSections) {
        truncated = true;
        break;
      }
    }
    if (sectionKeys.size >= maxPrepareSections) break;
  }

  const selected = [...sectionKeys.values()];
  const entries = selected.map((key) =>
    toBackendKey(runtime.map.worldId, key)
  );
  const preparation =
    entries.length === 0
      ? null
      : await prepareSections(runtime, entries, request.signal);
  try {
    request.signal?.throwIfAborted();
    const read = neighborRead(runtime, dim);
    const scan = {
      columns: 0,
      cells: 0,
      knownBlocked: 0,
      unknown: 0,
      stale: 0,
      unsupported: 0,
      notResident: 0,
    };
    const residentColumn = (x: number, z: number): boolean => {
      for (const key of columnSections(dim, x, z, anchorY)) {
        const backendKey: SectionKey = {
          worldId: runtime.map.worldId,
          dim: key.dim,
          cx: key.cx,
          cz: key.cz,
          sy: key.sy,
        };
        const residency = runtime.map.sectionResidency(backendKey).residency;
        // `no_record` means the section was never observed, which is an
        // unknown cell fact rather than an unreadable committed page.
        if (
          residency === "not_resident" ||
          residency === "loading" ||
          residency === "load_failed"
        ) {
          return false;
        }
      }
      return true;
    };

    for (const column of columns) {
      scan.columns += 1;
      if (!residentColumn(column.x, column.z)) {
        scan.notResident += 1;
        continue;
      }
      for (
        let y = Math.floor(anchorY) + FRONTIER_FOOT_RANGE;
        y >= Math.floor(anchorY) - FRONTIER_FOOT_RANGE;
        y -= 1
      ) {
        scan.cells += 1;
        if (scan.cells >= maxCells) {
          truncated = true;
          break;
        }
        const supportView = runtime.map.cellAt(
          dim,
          column.x,
          y - 1,
          column.z
        );
        const feetView = runtime.map.cellAt(dim, column.x, y, column.z);
        const headView = runtime.map.cellAt(dim, column.x, y + 1, column.z);
        if (!supportView.observed || !feetView.observed || !headView.observed) {
          scan.unknown += 1;
          continue;
        }
        if (
          !evidenceFresh(runtime, supportView.evidence) ||
          !evidenceFresh(runtime, feetView.evidence) ||
          !evidenceFresh(runtime, headView.evidence)
        ) {
          scan.stale += 1;
          continue;
        }
        if (
          !supportView.evidence.observation.stateComplete ||
          !feetView.evidence.observation.stateComplete ||
          !headView.evidence.observation.stateComplete
        ) {
          scan.unsupported += 1;
          continue;
        }
        const support = request.shapeProvider.resolve(
          {
            name: supportView.evidence.observation.state.name,
            properties: supportView.evidence.observation.state.properties,
          },
          { x: column.x, y: y - 1, z: column.z },
          read
        );
        if (support.kind !== "shape") {
          scan.unsupported += 1;
          continue;
        }
        const standable = support.shape.supportFaces.some(
          (face) => Math.abs(face.top - 1) <= 1e-6
        );
        if (!standable) {
          scan.knownBlocked += 1;
          continue;
        }
        const feetShape = request.shapeProvider.resolve(
          {
            name: feetView.evidence.observation.state.name,
            properties: feetView.evidence.observation.state.properties,
          },
          { x: column.x, y, z: column.z },
          read
        );
        const headShape = request.shapeProvider.resolve(
          {
            name: headView.evidence.observation.state.name,
            properties: headView.evidence.observation.state.properties,
          },
          { x: column.x, y: y + 1, z: column.z },
          read
        );
        if (
          feetShape.kind !== "shape" ||
          headShape.kind !== "shape" ||
          feetShape.shape.boxes.length > 0 ||
          headShape.shape.boxes.length > 0
        ) {
          scan.knownBlocked += 1;
          continue;
        }
        let unknownNeighbors = 0;
        for (const [dx, dz] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ] as const) {
          const feetNeighbor = runtime.map.cellAt(
            dim,
            column.x + dx,
            y,
            column.z + dz
          );
          const headNeighbor = runtime.map.cellAt(
            dim,
            column.x + dx,
            y + 1,
            column.z + dz
          );
          if (
            !feetNeighbor.observed ||
            !headNeighbor.observed ||
            !evidenceFresh(runtime, feetNeighbor.evidence) ||
            !evidenceFresh(runtime, headNeighbor.evidence)
          ) {
            unknownNeighbors += 1;
          }
        }
        if (unknownNeighbors === 0) continue;
        const frontier: MinecraftRouteFrontierCandidate = Object.freeze({
          feet: Object.freeze({
            x: column.x + 0.5,
            y,
            z: column.z + 0.5,
          }),
          cell: Object.freeze({ x: column.x, y, z: column.z }),
          along: column.along,
          lateral: column.lateral,
          unknownNeighbors,
        });
        return Object.freeze({
          frontier,
          scan: Object.freeze({ ...scan }),
          truncated,
          reason: "frontier found",
          preparation:
            preparation === null
              ? null
              : preparationOf(preparation, entries.length),
        });
      }
      if (scan.cells >= maxCells) break;
    }
    return Object.freeze({
      frontier: null,
      scan: Object.freeze({ ...scan }),
      truncated,
      reason:
        scan.notResident > 0
          ? "some corridor sections are not resident"
          : "no observed frontier in the authorization corridor",
      preparation:
        preparation === null
          ? null
          : preparationOf(preparation, entries.length),
    });
  } finally {
    if (preparation !== null) {
      releaseLeases(runtime, preparation.leaseTokens);
    }
  }
}

/** Prepares limited route sections and releases the lease before returning. */
export async function prepareRouteSections(
  runtime: SpatialReadRuntime,
  sections: readonly MinecraftRouteSectionKey[],
  signal?: AbortSignal
): Promise<MinecraftRoutePreparation> {
  if (sections.length === 0) {
    return EMPTY_PREPARATION;
  }
  const unique = new Map<string, MinecraftRouteSectionKey>();
  for (const section of sections) {
    const key: MinecraftRouteSectionKey = Object.freeze({
      dim: requireDim(section.dim),
      cx: requireSafeInteger(section.cx, "cx"),
      cz: requireSafeInteger(section.cz, "cz"),
      sy: requireSafeInteger(section.sy, "sy"),
    });
    unique.set(sectionId(key), key);
  }
  const entries = [...unique.values()].map((key) =>
    toBackendKey(runtime.map.worldId, key)
  );
  const preparation = await prepareSections(runtime, entries, signal);
  try {
    return preparationOf(preparation, entries.length);
  } finally {
    releaseLeases(runtime, preparation.leaseTokens);
  }
}

/** Records a measured stance cell; route candidates never call this. */
export function recordMeasuredStance(
  runtime: SpatialReadRuntime,
  position: MinecraftRouteVec3,
  dim: string
): { readonly recorded: boolean; readonly reason: string | null } {
  const point = requirePoint(position, "position");
  const dimension = requireDim(dim);
  const cell = Object.freeze({
    x: Math.floor(point.x),
    y: Math.floor(point.y + 0.05),
    z: Math.floor(point.z),
  });
  try {
    runtime.map.markTraversed(dimension, cell);
    return Object.freeze({ recorded: true, reason: null });
  } catch (error) {
    return Object.freeze({
      recorded: false,
      reason: `measured stance was not recorded: ${String(error)}`,
    });
  }
}

