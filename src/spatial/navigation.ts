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
  cellIndex,
  DEFAULT_LAND_SEARCH_MAX_EDGES,
  DEFAULT_LAND_SEARCH_MAX_NODES,
  evaluateLandTransition,
  evaluateWalkStep,
  evaluateWalkTo,
  MAX_STEP_RISE,
  resolveLandLimits,
  searchLandRouteAsync,
  type LandSectionDependency,
  type LandTransitionEvaluation,
  type LandTransitionQuery,
  type NeighborRead,
  type SectionKey,
  type StepEvaluation,
  type StepQuery,
  type UnitBox,
} from "@ludensagent/minecraft-3d-memory";

import { FLUID_BLOCKS, WATER_BLOCKS } from "../capabilities/observe.ts";
import {
  FEET_CELL_SURFACE_TOLERANCE,
  feetCellY,
  isSubCellClimbDismountGeometry,
  isSubCellDropGeometry,
  MAX_FENCE_DISMOUNT_DROP,
  MAX_WALK_STEP_HEIGHT,
  MAX_WALK_SURFACE_DELTA,
  MIN_SUBCELL_CENTERING_STEP,
  needsCellSurfaceMatch,
  TARGET_SURFACE_Y_RANGE,
} from "../navigation/coordinates.ts";
import {
  CLIMBABLE_BLOCK_NAMES,
  PORTAL_BLOCKS,
  PORTAL_UNSUPPORTED_DETAIL_PREFIX,
  protrudingBoxesOf,
  protrudingSupportFacesOf,
} from "../navigation/rules.ts";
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

const DEFAULT_MAX_PREPARE_SECTIONS = 128;
const DEFAULT_FRONTIER_COLUMNS = 128;
const DEFAULT_FRONTIER_CELLS = 4096;
const FRONTIER_FOOT_RANGE = 16;
const MAX_PRECHECK_NODES = 80;
const MAX_PRECHECK_READS = 8192;
const LONG_RANGE_HEURISTIC_DISTANCE = 48;
const LONG_RANGE_HEURISTIC_WEIGHT = 2.0;
/** The adapter uses the land search backend's default drop range. */
const LAND_SEARCH_MAX_DROP = 4;
const LAND_CARDINAL_OFFSETS = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
/** Limits repeated backend reads while the caller's budget counts unique cells. */
const BACKEND_RAW_SURFACE_READ_CAP = 2_097_152;
/**
 * Multiplier giving the backend enough raw `columnSurfaces` headroom when the
 * caller's `maxSurfaceReads` budget is enforced on deduplicated unique cells.
 */
const RAW_SURFACE_READ_MULTIPLIER = 32;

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
    return Object.freeze({ kind: "exact", ...(arrival.coordinates === "cell" ? { coordinates: "cell" } : {}) });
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

function routeTargetDistance(
  point: MinecraftRouteVec3,
  target: MinecraftRouteVec3,
  arrival: MinecraftRouteArrival,
  goalMetric: "3d" | "horizontal"
): number {
  if (arrival.kind === "near" && arrival.coordinates === "cell") {
    return Math.hypot(
      Math.floor(point.x) - Math.floor(target.x),
      goalMetric === "horizontal" ? 0 : feetCellY(point.y) - feetCellY(target.y),
      Math.floor(point.z) - Math.floor(target.z)
    );
  }
  return Math.hypot(
    point.x - target.x,
    goalMetric === "horizontal" ? 0 : point.y - target.y,
    point.z - target.z
  );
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

function isMicroElevation(edge: RawTrackedEdge): boolean {
  return (edge.kind === "step" || edge.kind === "drop") && edge.from !== undefined &&
    Math.abs(edge.to.y - edge.from.y) <= MAX_WALK_SURFACE_DELTA + GATE_EPS &&
    !(edge.kind === "drop" && isSubCellDropGeometry(edge.from, edge.to));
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
}, normalizeMicro: boolean): MinecraftRouteTransition {
  const microWalk = normalizeMicro && isMicroElevation(transition);
  return Object.freeze({
    kind: microWalk ? "walk" : transition.kind,
    from: frozenPoint(transition.from),
    to: frozenPoint(transition.to),
    cost: microWalk ? 1 : transition.cost,
    hazards: Object.freeze(transition.hazards.map(mapHazard)),
  });
}

interface RawRouteBoundary {
  readonly from: MinecraftRouteVec3;
  readonly to: MinecraftRouteVec3;
  readonly status: string;
  readonly reason: string;
  readonly supportColumn?:
    | { readonly minY: number; readonly maxY: number }
    | undefined;
  readonly evidenceCells?: readonly MinecraftRouteVec3[] | undefined;
}

function mapBoundary(boundary: RawRouteBoundary): MinecraftRouteBoundary {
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
    ...(boundary.evidenceCells === undefined || boundary.evidenceCells.length === 0
      ? {}
      : {
          evidenceCells: Object.freeze(boundary.evidenceCells.map(frozenPoint)),
        }),
  });
}

export interface RawTrackedEdge {
  readonly kind?: MinecraftRouteMovementKind;
  readonly from?: MinecraftRouteVec3;
  readonly to: MinecraftRouteVec3;
  readonly baseCost?: number;
  readonly hazards?: readonly {
    readonly kind: string;
    readonly pos: MinecraftRouteVec3;
    readonly basis: "observed" | "derived";
    readonly detail: string;
  }[];
}

export interface RawTrackedPrefix {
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
  readonly knownBlockerAhead?: RawRouteBoundary;
}

export interface TimeBudgetPrefixTracker {
  reset(): void;
  recordEdge(edge: RawTrackedEdge, extraCost?: number): void;
  build(): RawTrackedPrefix | undefined;
}

/**
 * Tracks relaxed open transitions observed by `edgePolicy` so a budget stop
 * can retain the closest reached prefix when the backend omits one.
 */
export function createTimeBudgetPrefixTracker(options: {
  readonly start: MinecraftRouteVec3;
  readonly target: MinecraftRouteVec3;
  readonly arrival: MinecraftRouteArrival;
  readonly goalMetric: "3d" | "horizontal";
  readonly maxRoutePoints?: number;
  readonly maxNodes?: number;
}): TimeBudgetPrefixTracker {
  const { start, target, arrival, goalMetric } = options;
  const maxRoutePoints = options.maxRoutePoints ?? 2048;
  const maxNodes = options.maxNodes ?? 2048;
  const nearRadius = arrival.kind === "near" ? (arrival.radius ?? 2) : 0;
  const targetDistance = (point: MinecraftRouteVec3): number =>
    routeTargetDistance(point, target, arrival, goalMetric);
  const remainingMetric = (point: MinecraftRouteVec3): number =>
    arrival.kind === "near"
      ? Math.max(0, targetDistance(point) - nearRadius)
      : targetDistance(point);
  const reached = (point: MinecraftRouteVec3): boolean =>
    arrival.kind === "exact"
      ? Math.abs(point.x - target.x) <= 1e-9 &&
        (goalMetric === "horizontal" || Math.abs(point.y - target.y) <= 1e-9) &&
        Math.abs(point.z - target.z) <= 1e-9
      : targetDistance(point) <= nearRadius + 1e-9;
  const keyOf = (point: MinecraftRouteVec3): string =>
    `${Math.round(point.x - start.x)},${point.y},${Math.round(point.z - start.z)}`;

  type TrackedNode = {
    readonly point: MinecraftRouteVec3;
    readonly g: number;
    readonly parent: TrackedNode | null;
    readonly via: RawTrackedPrefix["transitions"][number] | null;
  };

  let nodes = new Map<string, TrackedNode>();
  let closest: TrackedNode = { point: start, g: 0, parent: null, via: null };
  let closestMetric = remainingMetric(start);

  const reset = (): void => {
    const startNode: TrackedNode = {
      point: { x: start.x, y: start.y, z: start.z },
      g: 0,
      parent: null,
      via: null,
    };
    nodes = new Map([[keyOf(start), startNode]]);
    closest = startNode;
    closestMetric = remainingMetric(start);
  };
  reset();

  return Object.freeze({
    reset,
    recordEdge(edge: RawTrackedEdge, extraCost = 0): void {
      if (edge.from === undefined || edge.kind === undefined) return;
      const fromNode = nodes.get(keyOf(edge.from));
      if (fromNode === undefined) return;
      const stepCost = (edge.baseCost ?? 1) + extraCost;
      const nextG = fromNode.g + stepCost;
      if (!Number.isFinite(nextG)) return;
      const toKey = keyOf(edge.to);
      const prev = nodes.get(toKey);
      if (prev !== undefined && nextG >= prev.g) return;
      if (prev === undefined && nodes.size >= maxNodes) return;
      const nextNode: TrackedNode = {
        point: { x: edge.to.x, y: edge.to.y, z: edge.to.z },
        g: nextG,
        parent: fromNode,
        via: {
          kind: edge.kind,
          from: { x: edge.from.x, y: edge.from.y, z: edge.from.z },
          to: { x: edge.to.x, y: edge.to.y, z: edge.to.z },
          cost: stepCost,
          hazards: edge.hazards ?? [],
        },
      };
      nodes.set(toKey, nextNode);
      const rem = remainingMetric(edge.to);
      if (
        closest === prev ||
        rem < closestMetric - 1e-6 ||
        (Math.abs(rem - closestMetric) <= 1e-6 &&
          closest.parent !== null &&
          nextG < closest.g)
      ) {
        closest = nextNode;
        closestMetric = rem;
      }
    },
    build(): RawTrackedPrefix | undefined {
      if (closest.parent === null) return undefined;
      const chain: TrackedNode[] = [];
      let cursor: TrackedNode | null = closest;
      while (cursor !== null) {
        chain.push(cursor);
        if (chain.length > maxRoutePoints) return undefined;
        cursor = cursor.parent;
      }
      chain.reverse();
      const endpoint = { ...chain[chain.length - 1]!.point };
      const points = chain.map((node) => ({ ...node.point }));
      const transitions: RawTrackedPrefix["transitions"][number][] = [];
      for (const node of chain) {
        if (node.via !== null) transitions.push(node.via);
      }
      return {
        endpoint,
        points,
        transitions,
        distanceToTarget: targetDistance(endpoint),
        atTarget: reached(endpoint),
        atStart: false,
      };
    },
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
}, normalizeMicro: boolean): MinecraftRoutePrefix {
  return Object.freeze({
    endpoint: frozenPoint(prefix.endpoint),
    points: Object.freeze(prefix.points.map(frozenPoint)),
    transitions: Object.freeze(prefix.transitions.map(transition => mapTransition(transition, normalizeMicro))),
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

const COLLISION_DETAIL_RE = /^collision with ([^\s]+) at \((-?\d+),\s*(-?\d+),\s*(-?\d+)\)$/;
const UNOBSERVED_NEIGHBOR_READ: NeighborRead = Object.freeze({
  cell: (x: number, y: number, z: number) => ({
    pos: { x, y, z },
    kind: "unobserved" as const,
  }),
});

/**
 * Re-attributes a collision reported in an intrinsically non-colliding cell
 * (e.g. `air` above a 1.5-tall fence, wall, or closed fence gate) back to the
 * protruding block at `y - 1`.
 */
function attributeProtrudingCollision(
  detail: string,
  cells: readonly MinecraftRouteVec3[] | undefined,
  read: NeighborRead,
  shapeProvider: MinecraftRouteSearchRequest["rules"]["shapeProvider"]
): { readonly detail: string; readonly cells: readonly MinecraftRouteVec3[] | undefined } | null {
  const match = COLLISION_DETAIL_RE.exec(detail);
  if (match === null) return null;
  const x = Number.parseInt(match[2]!, 10);
  const y = Number.parseInt(match[3]!, 10);
  const z = Number.parseInt(match[4]!, 10);
  const hit = read.cell(x, y, z);
  if (hit.kind !== "observed") return null;
  const hitIntrinsic = shapeProvider.resolve(hit.state, hit.pos, UNOBSERVED_NEIGHBOR_READ);
  if (hitIntrinsic.kind !== "shape" || hitIntrinsic.shape.boxes.length > 0) return null;
  const below = read.cell(x, y - 1, z);
  if (below.kind !== "observed") return null;
  const belowShape = shapeProvider.resolve(below.state, below.pos, UNOBSERVED_NEIGHBOR_READ);
  if (belowShape.kind !== "shape" || protrudingBoxesOf(belowShape.shape).length === 0) return null;
  const belowCell = Object.freeze({ x, y: y - 1, z });
  const mappedCells = cells === undefined
    ? undefined
    : Object.freeze(
        cells.map((cell) =>
          cell.x === x && cell.y === y && cell.z === z ? belowCell : frozenPoint(cell)
        )
      );
  return {
    detail: `collision with ${below.state.name} at (${x}, ${y - 1}, ${z})`,
    cells: mappedCells,
  };
}

function mapStepEvaluation(
  evaluation: StepEvaluation,
  preparation: MinecraftRoutePreparation | null,
  read?: NeighborRead,
  shapeProvider?: MinecraftRouteSearchRequest["rules"]["shapeProvider"]
): MinecraftRouteTransitionVerdict {
  const reasons: MinecraftRouteTransitionReason[] = [];
  if (evaluation.problem !== undefined) {
    const rawDetail = evaluation.problem.detail ?? evaluation.reason ?? evaluation.problem.kind;
    const rawCells = evaluation.problem.cells.map(frozenPoint);
    const attributed =
      evaluation.problem.kind === "collision" && read !== undefined && shapeProvider !== undefined
        ? attributeProtrudingCollision(rawDetail, rawCells, read, shapeProvider)
        : null;
    reasons.push(
      Object.freeze({
        kind: evaluation.problem.kind,
        detail: attributed?.detail ?? rawDetail,
        cells: Object.freeze(attributed?.cells ?? rawCells),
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
  preparation: MinecraftRoutePreparation | null,
  kind: MinecraftRouteMovementKind,
  read?: NeighborRead,
  shapeProvider?: MinecraftRouteSearchRequest["rules"]["shapeProvider"]
): MinecraftRouteTransitionVerdict {
  return Object.freeze({
    status: evaluation.status as MinecraftRouteTransitionStatus,
    assurance: "geometry_only",
    executable: false,
    kind,
    from: frozenPoint(evaluation.from),
    to: frozenPoint(evaluation.to),
    reasons: Object.freeze(
      evaluation.reasons.map((reason) => {
        const rawCells = reason.cells.map(frozenPoint);
        const attributed =
          reason.kind === "collision" && read !== undefined && shapeProvider !== undefined
            ? attributeProtrudingCollision(reason.detail, rawCells, read, shapeProvider)
            : null;
        return Object.freeze({
          kind: reason.kind,
          detail: attributed?.detail ?? reason.detail,
          cells: Object.freeze(attributed?.cells ?? rawCells),
        });
      })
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

type SpatialMap = SpatialReadRuntime["map"];
type SpatialCellView = ReturnType<SpatialMap["cellAt"]>;
type SpatialSectionRef = ReturnType<SpatialMap["sectionRef"]>;

interface SearchMapView {
  readonly map: SpatialMap;
  readonly abortSignal: AbortSignal;
  readonly budgetExhausted: boolean;
  readonly mutatedDuringSearch: boolean;
  dispose(): void;
}

interface UniqueCellTracker {
  readonly size: number;
  tryAdd(dim: string, x: number, y: number, z: number, limit: number | undefined): boolean;
}

function createUniqueCellTracker(
  primaryDim: string,
  baseCx: number,
  baseCz: number,
  baseSy: number
): UniqueCellTracker {
  const wordsBySection = new Map<number, Uint32Array>();
  const fallback = new Set<string>();
  let count = 0;
  return {
    get size() {
      return count;
    },
    tryAdd(dim, x, y, z, limit) {
      if (dim === primaryDim && (x | 0) === x && (y | 0) === y && (z | 0) === z) {
        const dcx = (x >> 4) - baseCx + 16_384;
        const dcz = (z >> 4) - baseCz + 16_384;
        const dsy = (y >> 4) - baseSy + 2_048;
        if ((dcx >>> 15) === 0 && (dcz >>> 15) === 0 && (dsy >>> 12) === 0) {
          const secKey = (dcx * 32_768 + dcz) * 4_096 + dsy;
          let words = wordsBySection.get(secKey);
          const idx = ((y & 15) << 8) | ((z & 15) << 4) | (x & 15);
          const wordIndex = idx >>> 5;
          const mask = 1 << (idx & 31);
          if (words !== undefined && (words[wordIndex]! & mask) !== 0) {
            return true;
          }
          if (limit !== undefined && count >= limit) {
            return false;
          }
          if (words === undefined) {
            words = new Uint32Array(128);
            wordsBySection.set(secKey, words);
          }
          words[wordIndex]! |= mask;
          count += 1;
          return true;
        }
      }
      const key = `${dim}|${x},${y},${z}`;
      if (fallback.has(key)) return true;
      if (limit !== undefined && count >= limit) return false;
      fallback.add(key);
      count += 1;
      return true;
    },
  };
}

/**
 * Per-search read-only view over the owner's single `VoxelMap`.
 *
 * Caches `sectionRef` and `residencyGeneration` within each synchronous slice
 * using packed integer section keys, clearing before every event-loop yield and
 * immediately on any `ChangeReport`. Tracks unique `(dim, x, y, z)` cells via
 * per-section bitsets (shared across a prepared retry) so repeated backend
 * `columnSurfaces` probes do not multiply `surfaceReads` budget usage or
 * allocate millions of strings/bound closures during deep underground searches.
 */
function createSearchMapView(
  source: SpatialMap,
  primaryDim: string,
  baseCx: number,
  baseCz: number,
  baseSy: number,
  uniqueCells: UniqueCellTracker,
  uniqueSurfaceReadLimit: number | undefined
): SearchMapView {
  const intSectionCache = new Map<number, SpatialSectionRef>();
  const intGenerationCache = new Map<number, number>();
  const strSectionCache = new Map<
    string,
    { readonly generation: number; readonly section: SpatialSectionRef }
  >();
  const readPackedSections = new Set<number>();
  const readStrSections = new Set<string>();
  const internalAbort = new AbortController();
  let budgetExhausted = false;
  let mutatedDuringSearch = false;
  let sliceFlushScheduled = false;
  let disposed = false;

  const clearSliceCaches = (): void => {
    sliceFlushScheduled = false;
    intSectionCache.clear();
    intGenerationCache.clear();
    strSectionCache.clear();
  };
  const scheduleSliceClear = (): void => {
    if (sliceFlushScheduled || disposed) return;
    sliceFlushScheduled = true;
    queueMicrotask(clearSliceCaches);
  };

  const packSectionKey = (dim: string, cx: number, cz: number, sy: number): number => {
    if (dim !== primaryDim) return -1;
    const dcx = cx - baseCx + 16_384;
    const dcz = cz - baseCz + 16_384;
    const dsy = sy - baseSy + 2_048;
    if ((dcx >>> 15) !== 0 || (dcz >>> 15) !== 0 || (dsy >>> 12) !== 0) return -1;
    return (dcx * 32_768 + dcz) * 4_096 + dsy;
  };

  const recordReadSection = (dim: string, cx: number, cz: number, sy: number): void => {
    const packed = packSectionKey(dim, cx, cz, sy);
    if (packed >= 0) readPackedSections.add(packed);
    else readStrSections.add(`${dim}|${cx},${cz},${sy}`);
  };

  const recordReadBlock = (dim: string, x: number, y: number, z: number): void => {
    const cx = (x | 0) === x ? x >> 4 : blockToSection(x, y, z).cx;
    const cz = (z | 0) === z ? z >> 4 : blockToSection(x, y, z).cz;
    const sy = (y | 0) === y ? y >> 4 : blockToSection(x, y, z).sy;
    recordReadSection(dim, cx, cz, sy);
  };

  const hasReadSection = (dim: string, cx: number, cz: number, sy: number): boolean => {
    const packed = packSectionKey(dim, cx, cz, sy);
    return packed >= 0
      ? readPackedSections.has(packed)
      : readStrSections.has(`${dim}|${cx},${cz},${sy}`);
  };

  const unsubscribe = source.subscribeChanges((report) => {
    clearSliceCaches();
    // Same-state refreshes (`invalidated === false`) and mutations in sections
    // this search never read do not corrupt the tracked prefix; match
    // `searchLandRouteAsync`'s dependency invalidation semantics.
    if (
      report.sections.some(
        (section) =>
          section.invalidated &&
          hasReadSection(section.key.dim, section.key.cx, section.key.cz, section.key.sy)
      )
    ) {
      mutatedDuringSearch = true;
    }
  });

  const cachedResidencyGeneration: SpatialMap["residencyGeneration"] = (dim, cx, cz, sy) => {
    const packed = packSectionKey(dim, cx, cz, sy);
    if (packed >= 0) {
      readPackedSections.add(packed);
      const hit = intGenerationCache.get(packed);
      if (hit !== undefined) return hit;
      scheduleSliceClear();
      const generation = source.residencyGeneration(dim, cx, cz, sy);
      intGenerationCache.set(packed, generation);
      return generation;
    }
    readStrSections.add(`${dim}|${cx},${cz},${sy}`);
    return source.residencyGeneration(dim, cx, cz, sy);
  };

  const cachedSectionRef: SpatialMap["sectionRef"] = (dim, x, y, z) => {
    if (!uniqueCells.tryAdd(dim, x, y, z, uniqueSurfaceReadLimit)) {
      budgetExhausted = true;
      if (!internalAbort.signal.aborted) {
        internalAbort.abort("reads");
      }
      return null;
    }
    const cx = (x | 0) === x ? x >> 4 : blockToSection(x, y, z).cx;
    const cz = (z | 0) === z ? z >> 4 : blockToSection(x, y, z).cz;
    const sy = (y | 0) === y ? y >> 4 : blockToSection(x, y, z).sy;
    const packed = packSectionKey(dim, cx, cz, sy);
    if (packed >= 0) {
      readPackedSections.add(packed);
      const cached = intSectionCache.get(packed);
      if (cached !== undefined) return cached;
      scheduleSliceClear();
      const section = source.sectionRef(dim, x, y, z);
      intSectionCache.set(packed, section);
      return section;
    }
    const secKey = `${dim}|${cx},${cz},${sy}`;
    readStrSections.add(secKey);
    const generation = source.residencyGeneration(dim, cx, cz, sy);
    const cached = strSectionCache.get(secKey);
    if (cached !== undefined && cached.generation === generation) {
      return cached.section;
    }
    scheduleSliceClear();
    const section = source.sectionRef(dim, x, y, z);
    strSectionCache.set(secKey, { generation, section });
    return section;
  };

  const viewMap = Object.assign(Object.create(source) as SpatialMap, {
    worldId: source.worldId,
    sectionRef: cachedSectionRef,
    residencyGeneration: cachedResidencyGeneration,
    cellAt: ((dim, x, y, z) => {
      recordReadBlock(dim, x, y, z);
      return source.cellAt(dim, x, y, z);
    }) as SpatialMap["cellAt"],
    historyAt: ((dim, x, y, z) => {
      recordReadBlock(dim, x, y, z);
      return source.historyAt(dim, x, y, z);
    }) as SpatialMap["historyAt"],
    sectionAt: ((dim, x, y, z) => {
      recordReadBlock(dim, x, y, z);
      return source.sectionAt(dim, x, y, z);
    }) as SpatialMap["sectionAt"],
    subscribeChanges: source.subscribeChanges.bind(source),
  });

  return {
    map: viewMap,
    abortSignal: internalAbort.signal,
    get budgetExhausted() {
      return budgetExhausted;
    },
    get mutatedDuringSearch() {
      return mutatedDuringSearch;
    },
    dispose() {
      disposed = true;
      unsubscribe();
      clearSliceCaches();
    },
  };
}

const PACKED_CELL_XZ_OFFSET = 131_072;
const PACKED_CELL_XZ_SPAN = 262_144;
const PACKED_CELL_Y_OFFSET = 2_048;
const PACKED_CELL_Y_SPAN = 4_096;

function cachedCellReader(
  map: SpatialMap,
  dim: string,
  origin?: MinecraftRouteVec3
): (x: number, y: number, z: number) => SpatialCellView {
  const baseX = origin === undefined ? 0 : Math.floor(origin.x);
  const baseY = origin === undefined ? 0 : Math.floor(origin.y);
  const baseZ = origin === undefined ? 0 : Math.floor(origin.z);
  const intCache = new Map<number, SpatialCellView>();
  const strCache = new Map<string, SpatialCellView>();
  return (x, y, z) => {
    if ((x | 0) === x && (y | 0) === y && (z | 0) === z) {
      const dx = x - baseX + PACKED_CELL_XZ_OFFSET;
      const dz = z - baseZ + PACKED_CELL_XZ_OFFSET;
      const dy = y - baseY + PACKED_CELL_Y_OFFSET;
      if (
        dx >= 0 && dx < PACKED_CELL_XZ_SPAN &&
        dz >= 0 && dz < PACKED_CELL_XZ_SPAN &&
        dy >= 0 && dy < PACKED_CELL_Y_SPAN
      ) {
        const packed = (dx * PACKED_CELL_XZ_SPAN + dz) * PACKED_CELL_Y_SPAN + dy;
        let view = intCache.get(packed);
        if (view === undefined) {
          view = map.cellAt(dim, x, y, z);
          intCache.set(packed, view);
        }
        return view;
      }
    }
    const key = `${x},${y},${z}`;
    let view = strCache.get(key);
    if (view === undefined) {
      view = map.cellAt(dim, x, y, z);
      strCache.set(key, view);
    }
    return view;
  };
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

function snapStandableTarget(
  target: MinecraftRouteVec3,
  latticeTarget: MinecraftRouteVec3,
  halfWidth: number,
  bodyHeight: number,
  horizontalRange: number,
  verticalRange: number,
  allowSurfaceSnap: boolean,
  exactCell: boolean,
  withinLimits: (feet: MinecraftRouteVec3) => boolean,
  read: NeighborRead,
  shapeProvider: MinecraftRouteSearchRequest["rules"]["shapeProvider"],
  accepts: (feet: MinecraftRouteVec3) => boolean,
  stopped: () => boolean
): MinecraftRouteVec3 | undefined {
  const y0 = Math.floor(target.y);
  const shapeCache = new Map<string, Extract<ReturnType<typeof shapeProvider.resolve>, { kind: "shape" }>["shape"] | null>();
  const shapeAt = (x: number, y: number, z: number) => {
    const key = `${x},${y},${z}`;
    const cached = shapeCache.get(key);
    if (cached !== undefined) return cached;
    const view = read.cell(x, y, z);
    const resolved = view.kind === "observed" &&
      !FLUID_BLOCKS.has(view.state.name.replace(/^minecraft:/, "")) &&
      view.state.properties.waterlogged !== "true"
      ? shapeProvider.resolve(view.state, view.pos, read)
      : null;
    const shape = resolved?.kind === "shape" ? resolved.shape : null;
    shapeCache.set(key, shape);
    return shape;
  };
  const overlapsFeet = (
    bounds: GateAabb,
    x: number,
    z: number,
    shape: Pick<GateAabb, "minX" | "maxX" | "minZ" | "maxZ">
  ) =>
    x + shape.maxX > bounds.minX + GATE_EPS && x + shape.minX < bounds.maxX - GATE_EPS &&
    z + shape.maxZ > bounds.minZ + GATE_EPS && z + shape.minZ < bounds.maxZ - GATE_EPS;
  function* footprintCells(bounds: GateAabb) {
    const minX = Math.floor(bounds.minX + GATE_EPS);
    const minZ = Math.floor(bounds.minZ + GATE_EPS);
    const spanX = Math.floor(bounds.maxX - GATE_EPS) - minX;
    const spanZ = Math.floor(bounds.maxZ - GATE_EPS) - minZ;
    for (let dx = 0; dx <= spanX; dx += 1) {
      for (let dz = 0; dz <= spanZ; dz += 1) {
        yield { x: minX + dx, z: minZ + dz };
      }
    }
  }
  function* supportHeights(bounds: GateAabb, minY: number, maxY: number, sameColumn = false) {
    for (const { x, z } of footprintCells(bounds)) {
      if (sameColumn && (x !== Math.floor(target.x) || z !== Math.floor(target.z))) continue;
      for (let dy = 0; dy <= maxY - minY; dy += 1) {
        if (stopped()) return;
        const y = minY + dy;
        for (const face of shapeAt(x, y, z)?.supportFaces ?? []) {
          if (overlapsFeet(bounds, x, z, face)) yield y + face.top;
        }
      }
    }
  }
  const clearBody = (bounds: GateAabb) => {
    const minY = Math.floor(bounds.minY + GATE_EPS);
    const spanY = Math.floor(bounds.maxY - GATE_EPS) - minY;
    for (const { x, z } of footprintCells(bounds)) {
      for (let dy = 0; dy <= spanY; dy += 1) {
        const y = minY + dy;
        const shape = shapeAt(x, y, z);
        if (shape === null || shape.boxes.some((box) =>
          y + box.maxY > bounds.minY + GATE_EPS && y + box.minY < bounds.maxY - GATE_EPS &&
          overlapsFeet(bounds, x, z, box)
        )) return false;
      }
    }
    return true;
  };
  const targetBounds = gateBodyAabb(latticeTarget, halfWidth, bodyHeight);
  const columnHeights = [...new Set(supportHeights(targetBounds, y0 - 1, y0 + 1))];
  if (columnHeights.some(y => Math.abs(y - latticeTarget.y) <= GATE_EPS) && clearBody(targetBounds)) {
    return undefined;
  }
  if (allowSurfaceSnap) {
    const partialHeights = [...new Set(supportHeights(targetBounds, y0 - 1, y0 + 1, true))];
    partialHeights.sort((a, b) => Math.abs(a - target.y) - Math.abs(b - target.y));
    for (const y of partialHeights) {
      const insideCell = exactCell && y >= y0 && y < y0 + 1;
      const upperTread = exactCell && y === y0 + 1 &&
        (shapeAt(Math.floor(target.x), y0, Math.floor(target.z))?.boxes.length ?? 0) > 1;
      if (!upperTread && (Number.isInteger(y) ||
          (!insideCell && Math.abs(y - target.y) > TARGET_SURFACE_Y_RANGE))) continue;
      const feet = { ...latticeTarget, y };
      if (withinLimits(feet) && clearBody(gateBodyAabb(feet, halfWidth, bodyHeight))) return feet;
    }
  }
  if (verticalRange === 0) return undefined;

  const candidates: { feet: MinecraftRouteVec3; distance: number; headroom: boolean }[] = [];
  for (let dx = -horizontalRange; dx <= horizontalRange; dx += 1) {
    for (let dz = -horizontalRange; dz <= horizontalRange; dz += 1) {
      if (Math.hypot(dx, dz) > horizontalRange) continue;
      if (stopped()) return undefined;
      const x = latticeTarget.x + dx;
      const z = latticeTarget.z + dz;
      const bounds = gateBodyAabb({ x, y: y0, z }, halfWidth, bodyHeight);
      const heights = new Set(supportHeights(bounds, y0 - verticalRange - 1, y0 + verticalRange));
      for (const y of heights) {
        const feet = { x, y, z };
        if (Math.abs(y - target.y) > verticalRange ||
          !accepts(feet) || !clearBody(gateBodyAabb(feet, halfWidth, bodyHeight))) continue;
        const headroomY = Math.floor(y) + 2;
        candidates.push({
          feet,
          distance: Math.hypot(dx, y - target.y, dz),
          headroom: clearBody({ ...bounds, minY: headroomY, maxY: headroomY + 1 }),
        });
      }
    }
  }
  candidates.sort((a, b) => a.distance - b.distance ||
    Number(b.headroom) - Number(a.headroom) ||
    a.feet.x - b.feet.x || a.feet.y - b.feet.y || a.feet.z - b.feet.z);
  return candidates[0]?.feet;
}

/** Runs a bounded geometry search with section preparation and raw-stance fallback. */
export async function searchRouteCandidate(
  runtime: SpatialReadRuntime,
  request: MinecraftRouteSearchRequest
): Promise<MinecraftRouteSearchResult> {
  const dim = requireDim(request.dim);
  const target = requirePoint(request.target, "target");
  const avoidTransitions = request.avoidTransitions;
  if (avoidTransitions !== undefined &&
      (!Array.isArray(avoidTransitions) || avoidTransitions.length > 128)) {
    throw new MinecraftSpatialError("invalid_request", "avoidTransitions must be an array of at most 128 entries");
  }
  const avoidanceCellKey = ({ x, y, z }: MinecraftRouteVec3) =>
    `${Math.floor(x)},${feetCellY(y)},${Math.floor(z)}`;
  const avoidedEdges = new Set<string>();
  const movementKinds: readonly MinecraftRouteMovementKind[] = ["walk", "step", "drop", "jump", "ladder"];
  for (const [index, entry] of (request.avoidTransitions ?? []).entries()) {
    const field = `avoidTransitions[${index}]`;
    if (entry === null || typeof entry !== "object") {
      throw new MinecraftSpatialError("invalid_request", `${field} must be a transition`);
    }
    const from = requirePoint(entry.fromCell, `${field}.fromCell`);
    const to = requirePoint(entry.toCell, `${field}.toCell`);
    if (entry.kind !== undefined && !movementKinds.includes(entry.kind)) {
      throw new MinecraftSpatialError("invalid_request", `${field}.kind must be a valid movement kind`);
    }
    const key = `${avoidanceCellKey(from)}->${avoidanceCellKey(to)}`;
    avoidedEdges.add(entry.kind === undefined ? key : `${key}|${entry.kind}`);
  }
  const minY =
    request.minY === undefined ? undefined : requireFinite(request.minY, "minY");
  const maxY =
    request.maxY === undefined ? undefined : requireFinite(request.maxY, "maxY");
  if (minY !== undefined && maxY !== undefined && minY > maxY) {
    throw new MinecraftSpatialError("invalid_request", "minY must be at most maxY");
  }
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
  const requestedHeuristicWeight = request.heuristicWeight;
  if (
    requestedHeuristicWeight !== undefined &&
    (!Number.isFinite(requestedHeuristicWeight) ||
      requestedHeuristicWeight < 1 ||
      requestedHeuristicWeight > 4)
  ) {
    throw new MinecraftSpatialError(
      "invalid_request",
      "heuristicWeight must be a finite number between 1 and 4"
    );
  }
  const arrival = mapArrival(request);
  const exactCell = arrival.kind === "exact" && arrival.coordinates === "cell";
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
  const maxJumpDistance =
    request.geometryLimits?.maxJumpDistance === undefined
      ? undefined
      : (() => {
          const value = requireFinite(
            request.geometryLimits.maxJumpDistance,
            "geometryLimits.maxJumpDistance"
          );
          if (value <= 0) {
            throw new MinecraftSpatialError(
              "invalid_request",
              "geometryLimits.maxJumpDistance must be positive"
            );
          }
          return value;
        })();
  const maxSurfaceReads =
    budget.maxSurfaceReads === undefined
      ? undefined
      : (() => {
          const value = requireSafeInteger(
            budget.maxSurfaceReads,
            "budget.maxSurfaceReads"
          );
          if (value <= 0) {
            throw new MinecraftSpatialError(
              "invalid_request",
              "budget.maxSurfaceReads must be positive"
            );
          }
          return value;
        })();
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
          const minAlong =
            request.corridor.minAlong === undefined
              ? undefined
              : requireFinite(request.corridor.minAlong, "corridor.minAlong");
          const maxAlong =
            request.corridor.maxAlong === undefined
              ? undefined
              : requireFinite(request.corridor.maxAlong, "corridor.maxAlong");
          if (
            minAlong !== undefined &&
            maxAlong !== undefined &&
            minAlong > maxAlong
          ) {
            throw new MinecraftSpatialError(
              "invalid_request",
              "corridor.minAlong must be at most corridor.maxAlong"
            );
          }
          return Object.freeze({
            origin,
            bearing: Object.freeze({ x: bx, z: bz }),
            maxLateral,
            ...(minAlong === undefined ? {} : { minAlong }),
            ...(maxAlong === undefined ? {} : { maxAlong }),
          });
        })();

  const heuristicWeight =
    requestedHeuristicWeight ??
    (corridor === undefined &&
    Math.hypot(target.x - bodyFeet.x, target.z - bodyFeet.z) > LONG_RANGE_HEURISTIC_DISTANCE
      ? LONG_RANGE_HEURISTIC_WEIGHT
      : undefined);

  const alongEdgePolicy =
    corridor === undefined ||
    (corridor.minAlong === undefined && corridor.maxAlong === undefined)
      ? undefined
      : (() => {
          const length = Math.hypot(corridor.bearing.x, corridor.bearing.z);
          const ux = corridor.bearing.x / length;
          const uz = corridor.bearing.z / length;
          const ox = corridor.origin.x;
          const oz = corridor.origin.z;
          const minAlong = corridor.minAlong;
          const maxAlong = corridor.maxAlong;
          return Object.freeze({
            version: "minecraft-corridor-along/v1",
            evaluate(edge: { readonly to: MinecraftRouteVec3 }) {
              const along = (edge.to.x - ox) * ux + (edge.to.z - oz) * uz;
              if (minAlong !== undefined && along < minAlong - GATE_EPS) {
                alongRejected = true;
                return { allow: false as const, reason: "behind_corridor_window" };
              }
              if (maxAlong !== undefined && along > maxAlong + GATE_EPS) {
                alongRejected = true;
                return { allow: false as const, reason: "past_corridor_distance" };
              }
              return { allow: true as const };
            },
          });
        })();

  let alongRejected = false;
  let descentRejected = false;
  let ascentRejected = false;
  let anyDescentRejected = false;
  let anyAscentRejected = false;
  type FluidRejection = LandHazardMatch & {
    readonly from: MinecraftRouteVec3;
    readonly to: MinecraftRouteVec3;
    readonly adjacent: boolean;
    readonly distanceToTarget: number;
  };
  const fluidSeverity = { lava: 3, hazard: 2, water: 1 };
  const fluidRejections = new Map<string, FluidRejection>();
  let firstFluidRejection: FluidRejection | undefined;
  const autoStepCeilingRejection: {
    first: {
      readonly block: string;
      readonly from: MinecraftRouteVec3;
      readonly to: MinecraftRouteVec3;
      readonly cell: MinecraftRouteVec3;
    } | null;
  } = { first: null };
  type DestinationSupportRejection = {
    readonly from: MinecraftRouteVec3;
    readonly to: MinecraftRouteVec3;
    readonly cell: MinecraftRouteVec3;
    readonly adjacent: boolean;
    readonly distanceToTarget: number;
  };
  const destinationSupportRejections = new Map<string, DestinationSupportRejection>();
  let firstDestinationSupportRejection: DestinationSupportRejection | undefined;
  const supportRejectionKey = ({ x, y, z }: MinecraftRouteVec3) => `${x},${y},${z}`;
  let deepestReachable: MinecraftRouteVec3 | null = null;
  const recordReachableDepth = (pt: MinecraftRouteVec3): void => {
    if (pt.y >= bodyFeet.y - 0.5) return;
    if (deepestReachable === null || pt.y < deepestReachable.y - 0.05) {
      deepestReachable = { x: pt.x, y: pt.y, z: pt.z };
      return;
    }
    if (Math.abs(pt.y - deepestReachable.y) <= 0.05) {
      const nextDist = Math.hypot(pt.x - target.x, pt.y - target.y, pt.z - target.z);
      const curDist = Math.hypot(
        deepestReachable.x - target.x,
        deepestReachable.y - target.y,
        deepestReachable.z - target.z
      );
      if (nextDist < curDist) {
        deepestReachable = { x: pt.x, y: pt.y, z: pt.z };
      }
    }
  };
  const baseEdgePolicy =
    minY === undefined && maxY === undefined
      ? alongEdgePolicy
      : Object.freeze({
          version: "minecraft-elevation-limits/v1",
          evaluate(edge: { readonly to: MinecraftRouteVec3 }) {
            const alongDecision = alongEdgePolicy?.evaluate(edge);
            if (minY !== undefined && edge.to.y < minY - GATE_EPS) {
              if (alongDecision?.allow !== false) {
                descentRejected = true;
                anyDescentRejected = true;
              }
              return { allow: false as const, reason: "descent_limit" };
            }
            if (maxY !== undefined && edge.to.y > maxY + GATE_EPS) {
              if (alongDecision?.allow !== false) {
                ascentRejected = true;
                anyAscentRejected = true;
              }
              return { allow: false as const, reason: "ascent_limit" };
            }
            return alongDecision ?? { allow: true as const };
          },
        });
  const allowTrackedPrefix =
    (request.evidenceMode ?? "current") === "current" || !runtime.staleRestoredEvidence;
  const prefixOptions = {
    start: bodyFeet,
    target,
    arrival: landArrival,
    goalMetric: request.goalMetric ?? ("3d" as const),
    ...(budget.maxRoutePoints === undefined
      ? {}
      : { maxRoutePoints: budget.maxRoutePoints }),
    ...(budget.maxNodes === undefined ? {} : { maxNodes: budget.maxNodes }),
  };
  let prefixTracker = createTimeBudgetPrefixTracker(prefixOptions);
  const bodyHalfWidth = Math.max(0, body.width) / 2;
  let policyCellReader = cachedCellReader(runtime.map, dim, bodyFeet);
  let policyNeighborRead = neighborRead(runtime, policyCellReader, (request.evidenceMode ?? "current") !== "current");
  let policyBurnHazardCost = createAdjacentBurnHazardCostReader(
    bodyHalfWidth,
    body.height,
    policyCellReader,
    bodyFeet
  );
  const normalizeMicro = request.allowed === undefined || request.allowed.includes("walk");
  const allowed = request.allowed === undefined || !normalizeMicro
    ? request.allowed
    : [...new Set([...request.allowed, "step", "drop"] as const)];
  let movementBoundary: RawRouteBoundary | undefined;
  let occupiedPortalCells: ReadonlySet<string> = new Set();
  let trackRecessedArrival = false;
  const isAvoidedEdge = (edge: RawTrackedEdge): boolean => {
    if (avoidedEdges.size === 0 || edge.from === undefined) return false;
    const key = `${avoidanceCellKey(edge.from)}->${avoidanceCellKey(edge.to)}`;
    return avoidedEdges.has(key) ||
      (edge.kind !== undefined && avoidedEdges.has(`${key}|${edge.kind}`)) ||
      (normalizeMicro && isMicroElevation(edge) && avoidedEdges.has(`${key}|walk`));
  };
  const recordMissingDestinationSupport = (from: MinecraftRouteVec3, to: MinecraftRouteVec3) => {
    const cell = missingDestinationHalfSpaceSupport(
      from, to, bodyHalfWidth, policyNeighborRead, request.rules.shapeProvider
    );
    if (cell === null) return false;
    const adjacent =
      Math.abs(Math.floor(to.x) - Math.floor(from.x)) + Math.abs(Math.floor(to.z) - Math.floor(from.z)) === 1;
    const distanceToTarget = routeTargetDistance(to, target, arrival, searchRequest.goalMetric);
    const rejection = { from, to, cell, adjacent, distanceToTarget };
    const key = supportRejectionKey(from);
    const previous = destinationSupportRejections.get(key);
    firstDestinationSupportRejection ??= rejection;
    if (previous === undefined || (adjacent && !previous.adjacent) ||
        (adjacent === previous.adjacent && distanceToTarget < previous.distanceToTarget)) {
      destinationSupportRejections.set(key, rejection);
    }
    return true;
  };
  const edgePolicy = Object.freeze({
    version: `${baseEdgePolicy?.version ?? "minecraft-depth-tracker/v1"}+fluid+walk-surface+drop-runout/v1`,
    evaluate(edge: RawTrackedEdge) {
      if (isAvoidedEdge(edge)) {
        return { allow: false as const, reason: "avoided_failed_transition" };
      }
      if (
        occupiedPortalCells.size > 0 &&
        bodyOverlapsCells(edge.to, bodyHalfWidth, body.height, occupiedPortalCells)
      ) {
        return { allow: false as const, reason: "portal_reentry" };
      }
      if (edge.kind !== undefined && request.allowed !== undefined &&
          !request.allowed.includes(edge.kind) && !(normalizeMicro && isMicroElevation(edge))) {
        movementBoundary ??= {
          from: edge.from ?? bodyFeet, to: edge.to, status: "UNSUPPORTED",
          reason: edge.kind + " is outside the requested movement kinds",
        };
        return { allow: false as const, reason: "movement_kind_limit" };
      }
      const decision = baseEdgePolicy?.evaluate(edge) ?? { allow: true as const };
      if (decision.allow) {
        const fluid = disallowedFluidHazard(
          edge.from,
          edge.to,
          edge.hazards,
          bodyHalfWidth,
          body.height,
          policyCellReader,
          edge.kind
        );
        if (fluid !== null) {
          const from = edge.from ?? bodyFeet;
          const { to } = edge;
          const adjacent =
            Math.abs(Math.floor(to.x) - Math.floor(from.x)) + Math.abs(Math.floor(to.z) - Math.floor(from.z)) === 1;
          const distanceToTarget = Math.hypot(to.x - target.x, to.y - target.y, to.z - target.z);
          const rejection = { ...fluid, from, to, adjacent, distanceToTarget };
          const key = supportRejectionKey(from);
          const previous = fluidRejections.get(key);
          firstFluidRejection ??= rejection;
          if (
            previous === undefined ||
            fluidSeverity[fluid.kind] > fluidSeverity[previous.kind] ||
            (fluid.kind === previous.kind &&
              ((adjacent && !previous.adjacent) ||
                (adjacent === previous.adjacent && distanceToTarget < previous.distanceToTarget)))
          ) {
            fluidRejections.set(key, rejection);
          }
          if (edge.kind === "drop" && (request.allowed === undefined || request.allowed.includes("walk"))) {
            // The backend can propose the lower landing without a separate walk edge.
            recordMissingDestinationSupport(from, { ...to, y: from.y });
          }
          return {
            allow: false as const,
            reason:
              fluid.kind === "lava"
                ? "lava_contact"
                : fluid.kind === "hazard"
                  ? "hazard_contact"
                  : "water_contact",
          };
        }
        const ceilingBlocker = autoStepCeilingBlocker(
          edge.from,
          edge.to,
          bodyHalfWidth,
          body.height,
          policyCellReader,
          policyNeighborRead,
          request.rules.shapeProvider
        );
        if (ceilingBlocker !== null) {
          autoStepCeilingRejection.first ??= {
            block: ceilingBlocker.block,
            from: edge.from ?? bodyFeet,
            to: edge.to,
            cell: ceilingBlocker.cell,
          };
          return { allow: false as const, reason: "auto_step_ceiling" };
        }
        if (edge.from !== undefined && edge.kind !== undefined && edge.kind !== "ladder" &&
            recordMissingDestinationSupport(edge.from, edge.to)) {
          return { allow: false as const, reason: "destination_cell_unsupported" };
        }
        recordReachableDepth(edge.to);
        const dropExtraCost =
          edge.from !== undefined && edge.to.y - edge.from.y < -MAX_WALK_STEP_HEIGHT
            ? (edge.from.y - edge.to.y - 1) * 12
            : 0;
        const overshootExtraCost =
          edge.from !== undefined && edge.kind === "drop" && edge.from.y - edge.to.y >= 2
            ? dropOvershootHazardExtraCost(edge.from, edge.to, policyCellReader)
            : 0;
        const extraCost = dropExtraCost + overshootExtraCost + policyBurnHazardCost(edge.to);
        if (allowTrackedPrefix || trackRecessedArrival) {
          prefixTracker.recordEdge(edge, extraCost);
        }
        if (extraCost > 0) {
          return { allow: true as const, extraCost };
        }
      }
      return decision;
    },
  });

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
    maxDrop: LAND_SEARCH_MAX_DROP,
    ...(heuristicWeight === undefined ? {} : { heuristicWeight }),
    ...(allowed === undefined ? {} : { allowed }),
    ...(corridor === undefined
      ? {}
      : {
          corridor: Object.freeze({
            origin: corridor.origin,
            bearing: corridor.bearing,
            maxLateral: corridor.maxLateral,
          }),
        }),
    ...(edgePolicy === undefined ? {} : { edgePolicy }),
    ...(maxJumpDistance === undefined
      ? {}
      : { geometryLimits: { maxJumpDistance } }),
    ...(budget.maxNodes === undefined ? {} : { maxNodes: budget.maxNodes }),
    ...(budget.maxEdges === undefined ? {} : { maxEdges: budget.maxEdges }),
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
    maxSliceMs: 5,
    maxWorkPerSlice: 512,
    clock,
  };

  let searches = 0;
  const baseSection = blockToSection(
    Math.floor(bodyFeet.x),
    Math.floor(bodyFeet.y),
    Math.floor(bodyFeet.z)
  );
  const uniqueCells = createUniqueCellTracker(
    dim,
    baseSection.cx,
    baseSection.cz,
    baseSection.sy
  );
  let totalRawSurfaceReads = 0;
  let uniqueBudgetExhausted = false;
  let concurrentInvalidated = false;
  let lastValidPrefix: RawTrackedPrefix | undefined;
  let preservedRetryPrefix: RawTrackedPrefix | undefined;
  const onLattice = (start: MinecraftRouteVec3) => ({
    x: Math.floor(target.x) + (start.x - Math.floor(start.x)),
    y: target.y,
    z: Math.floor(target.z) + (start.z - Math.floor(start.z)),
  });
  let stanceRules = request.rules;
  const needsSurfaceArrival = (start: MinecraftRouteVec3) => arrival.coordinates === "cell" &&
    searchRequest.goalMetric === "3d" && needsCellSurfaceMatch(start, target, arrival.radius ?? 0);
  const run = async (
    calibration?: MinecraftRouteTransition,
    snapped?: MinecraftRouteVec3,
    remaining?: { readonly maxNodes: number; readonly maxEdges: number; readonly maxSearchMs: number; readonly maxSurfaceReads?: number }
  ) => {
    searches += 1;
    movementBoundary = undefined;
    alongRejected = false;
    descentRejected = false;
    ascentRejected = false;
    fluidRejections.clear();
    firstFluidRejection = undefined;
    autoStepCeilingRejection.first = null;
    destinationSupportRejections.clear();
    firstDestinationSupportRejection = undefined;
    deepestReachable = null;
    lastValidPrefix = undefined;
    policyCellReader = cachedCellReader(runtime.map, dim, bodyFeet);
    policyNeighborRead = neighborRead(runtime, policyCellReader, (request.evidenceMode ?? "current") !== "current");
    policyBurnHazardCost = createAdjacentBurnHazardCostReader(
      bodyHalfWidth,
      body.height,
      policyCellReader,
      bodyFeet
    );
    const start = calibration?.to ?? bodyFeet;
    const surfaceMismatch = needsSurfaceArrival(start);
    const exactSurface = surfaceMismatch && (arrival.radius ?? 0) < 1;
    // The 3D-memory backend floors Y for cell-coordinate near checks, while
    // arrivalDistance uses feetCellY. On 0.85..0.999 elevated surfaces (chests,
    // farmland, dirt_path, soul_sand), tighten goalArrival so the backend does
    // not falsely short-circuit on start, while tracking the full landArrival
    // radius in prefixTracker so reachable cells at exact flooredCellDist still succeed.
    const flooredCellDist =
      snapped === undefined &&
      !surfaceMismatch &&
      landArrival.kind === "near" &&
      landArrival.coordinates === "cell" &&
      searchRequest.goalMetric === "3d" &&
      feetCellY(start.y) !== Math.floor(start.y)
        ? Math.hypot(
            Math.floor(start.x) - Math.floor(target.x),
            Math.floor(start.y) - Math.floor(target.y),
            Math.floor(start.z) - Math.floor(target.z)
          )
        : null;
    const recessedFalseReached =
      flooredCellDist !== null &&
      landArrival.kind === "near" &&
      flooredCellDist <= landArrival.radius + GATE_EPS &&
      routeTargetDistance(start, target, landArrival, "3d") > landArrival.radius + GATE_EPS;
    const exactRecessedStart = recessedFalseReached && flooredCellDist <= GATE_EPS;
    trackRecessedArrival = recessedFalseReached;
    const goal = snapped ?? (exactCell || exactSurface || exactRecessedStart
      ? onLattice(start) : surfaceMismatch
        ? { x: Math.floor(target.x) + 0.5, y: target.y, z: Math.floor(target.z) + 0.5 }
        : target);
    const goalArrival = snapped !== undefined || exactSurface || exactRecessedStart
      ? { kind: "exact" as const }
      : surfaceMismatch && landArrival.kind === "near"
        ? { ...landArrival, coordinates: "continuous" as const }
        : recessedFalseReached && landArrival.kind === "near"
          ? { ...landArrival, radius: Math.max(0, flooredCellDist - 0.01) }
          : landArrival;
    const goalMetric = snapped === undefined ? searchRequest.goalMetric : "3d";
    const maxRoutePoints = (budget.maxRoutePoints ?? 2048) - (calibration === undefined ? 0 : 1);
    prefixTracker = createTimeBudgetPrefixTracker({
      ...prefixOptions,
      start,
      target: recessedFalseReached ? target : goal,
      arrival: recessedFalseReached ? landArrival : goalArrival,
      goalMetric,
      maxRoutePoints,
    });
    const readLimit = remaining?.maxSurfaceReads === undefined
      ? maxSurfaceReads
      : Math.min(maxSurfaceReads ?? Infinity, uniqueCells.size + remaining.maxSurfaceReads);
    const view = createSearchMapView(
      runtime.map,
      dim,
      baseSection.cx,
      baseSection.cz,
      baseSection.sy,
      uniqueCells,
      readLimit
    );
    const signal =
      request.signal === undefined
        ? view.abortSignal
        : AbortSignal.any([request.signal, view.abortSignal]);
    const remainingUnique =
      readLimit === undefined
        ? undefined
        : Math.max(1, readLimit - uniqueCells.size);
    const rawLimit =
      remainingUnique === undefined
        ? undefined
        : Math.max(
            remainingUnique,
            Math.min(
              remaining?.maxSurfaceReads ?? BACKEND_RAW_SURFACE_READ_CAP,
              BACKEND_RAW_SURFACE_READ_CAP,
              remainingUnique * RAW_SURFACE_READ_MULTIPLIER
            )
          );
    const baseRunRules = calibration === undefined ? stanceRules : request.rules;
    const allowGroundMoves =
      allowed === undefined ||
      allowed.includes("walk") ||
      allowed.includes("step") ||
      allowed.includes("drop") ||
      allowed.includes("jump");
    const runRules =
      allowGroundMoves && baseRunRules.climbProvider !== undefined
        ? rulesWithGroundedVinePassthrough(
            baseRunRules,
            policyCellReader,
            policyNeighborRead
          )
        : baseRunRules;
    try {
      const outcome = await searchLandRouteAsync(
        view.map,
        {
          ...searchRequest,
          rules: runRules,
          body: { ...searchRequest.body, feet: start },
          to: goal, arrival: goalArrival, goalMetric,
          ...(calibration === undefined ? {} : { maxRoutePoints }),
          ...remaining,
          ...(rawLimit === undefined ? {} : { maxSurfaceReads: rawLimit }),
          signal,
        },
        now
      );
      totalRawSurfaceReads += outcome.stats.surfaceReads;
      if (!request.signal?.aborted && view.budgetExhausted) {
        if (view.mutatedDuringSearch && outcome.status === "CANCELLED") {
          concurrentInvalidated = true;
        } else {
          uniqueBudgetExhausted = true;
        }
      }
      const trackedRecessed =
        recessedFalseReached &&
        outcome.status !== "FOUND" &&
        outcome.status !== "CANCELLED" &&
        outcome.status !== "INVALIDATED" &&
        !request.signal?.aborted &&
        !view.mutatedDuringSearch &&
        !uniqueBudgetExhausted
          ? prefixTracker.build()
          : undefined;
      const promotedFound =
        trackedRecessed !== undefined &&
        trackedRecessed.atTarget &&
        !trackedRecessed.atStart &&
        trackedRecessed.transitions.length > 0
          ? trackedRecessed
          : undefined;
      let resolvedPrefix: RawTrackedPrefix | undefined = outcome.prefix;
      if (
        allowTrackedPrefix &&
        promotedFound === undefined &&
        !request.signal?.aborted &&
        !view.mutatedDuringSearch &&
        (uniqueBudgetExhausted ||
          (outcome.status !== "CANCELLED" && outcome.status !== "INVALIDATED"))
      ) {
        const candidatePrefix =
          outcome.prefix ?? prefixTracker.build();
        if (
          candidatePrefix !== undefined &&
          !candidatePrefix.atStart &&
          candidatePrefix.transitions.length > 0
        ) {
          lastValidPrefix = candidatePrefix;
          resolvedPrefix = candidatePrefix;
        }
      }
      const withCalibration = (prefix: RawTrackedPrefix): RawTrackedPrefix | undefined => {
        if (calibration !== undefined && prefix.atStart) return undefined;
        const distanceToTarget = routeTargetDistance(prefix.endpoint, target, arrival, searchRequest.goalMetric);
        const original = goal === target ? prefix : {
          ...prefix,
          distanceToTarget,
        };
        return calibration === undefined ? original : {
          ...original,
          points: [bodyFeet, ...prefix.points],
          transitions: [calibration, ...prefix.transitions],
        };
      };
      if (lastValidPrefix !== undefined) lastValidPrefix = withCalibration(lastValidPrefix);
      const effectiveStatus = promotedFound !== undefined ? ("FOUND" as const) : outcome.status;
      const effectivePoints =
        promotedFound !== undefined
          ? promotedFound.points.map((point) => ({ ...point }))
          : outcome.points;
      const effectiveTransitions =
        promotedFound !== undefined
          ? promotedFound.transitions.map((edge) => ({
              ...edge,
              hazards: edge.hazards.map((hazard) => ({ ...hazard })),
            }))
          : outcome.transitions;
      const effectiveCost =
        promotedFound !== undefined
          ? promotedFound.transitions.reduce((sum, edge) => sum + edge.cost, 0)
          : outcome.cost;
      const calibratedFound = calibration !== undefined && effectiveStatus === "FOUND";
      return {
        ...outcome,
        status: effectiveStatus,
        reason:
          promotedFound !== undefined
            ? "voxel geometry candidate found; current action checks and measured arrival remain required"
            : outcome.reason,
        points: calibratedFound
          ? [bodyFeet, ...effectivePoints]
          : calibration !== undefined
            ? [bodyFeet]
            : effectivePoints,
        transitions: calibratedFound
          ? [calibration, ...effectiveTransitions]
          : effectiveTransitions,
        cost: calibratedFound ? effectiveCost + calibration.cost : effectiveCost,
        from: bodyFeet,
        target,
        arrival: landArrival,
        goalMetric: searchRequest.goalMetric,
        ...(promotedFound !== undefined
          ? { prefix: undefined }
          : resolvedPrefix === undefined
            ? {}
            : { prefix: withCalibration(resolvedPrefix) }),
      };
    } finally {
      view.dispose();
    }
  };

  let preparation: MinecraftRoutePreparation | null = null;
  const allLeaseTokens: string[] = [];
  const attemptedSectionIds = new Set<string>();
  let totalPreparedRequested = 0;
  let totalPreparedResident = 0;
  let totalPreparedAlreadyResident = 0;
  let totalPreparedNoRecord = 0;
  let totalPreparedNotReady = 0;
  let totalPreparedEvicted = 0;
  let anyPreparationFailed = false;
  const canContinue = () => !request.signal?.aborted &&
    (budget.deadlineMs === undefined || clock() < budget.deadlineMs);
  const prepare = async (
    sections: readonly MinecraftRouteSectionKey[],
    onlyMissing = false,
    cap = maxPrepareSections
  ) => {
    const remainingCap = Math.min(cap, maxPrepareSections - totalPreparedRequested);
    if (remainingCap <= 0) return false;
    const entries: SectionKeyWithKey[] = [];
    for (const section of sections) {
      const entry = toBackendKey(runtime.map.worldId, section);
      if (attemptedSectionIds.has(entry.id)) continue;
      if (onlyMissing && runtime.map.sectionResidency(entry.key).residency !== "not_resident") continue;
      attemptedSectionIds.add(entry.id);
      entries.push(entry);
      if (entries.length >= remainingCap) break;
    }
    if (entries.length === 0) return false;
    try {
      totalPreparedRequested += entries.length;
      const prepared = await prepareSections(runtime, entries, request.signal);
      allLeaseTokens.push(...prepared.leaseTokens);
      totalPreparedResident += prepared.resident.size;
      totalPreparedAlreadyResident += prepared.alreadyResident;
      totalPreparedNoRecord += prepared.absent.size;
      totalPreparedNotReady += prepared.loading.size;
      totalPreparedEvicted += prepared.evicted;
      if (prepared.unreadable.size > 0) anyPreparationFailed = true;
      preparation = Object.freeze({
        requested: totalPreparedRequested,
        prepared: totalPreparedResident,
        alreadyResident: totalPreparedAlreadyResident,
        noRecord: totalPreparedNoRecord,
        notReady: totalPreparedNotReady,
        evicted: totalPreparedEvicted,
        failed: anyPreparationFailed,
        capacity: null,
      });
      return prepared.resident.size > 0;
    } catch (error) {
      if (onlyMissing && request.signal?.aborted) return false;
      throw error;
    }
  };
  const insideCorridor = (point: MinecraftRouteVec3) => {
    if (corridor === undefined) return true;
    const { origin, bearing, maxLateral } = corridor;
    const lateral = Math.abs((point.x - origin.x) * bearing.z - (point.z - origin.z) * bearing.x) /
      Math.hypot(bearing.x, bearing.z);
    return lateral <= maxLateral + GATE_EPS && alongEdgePolicy?.evaluate({ to: point }).allow !== false;
  };
  const withinElevation = (point: MinecraftRouteVec3) =>
    point.y >= (minY ?? -Infinity) - GATE_EPS && point.y <= (maxY ?? Infinity) + GATE_EPS;
  const awayFromCenter = (point: MinecraftRouteVec3, tolerance: number) =>
    Math.abs(point.x - (Math.floor(point.x) + 0.5)) > tolerance ||
    Math.abs(point.z - (Math.floor(point.z) + 0.5)) > tolerance;
  const currentEvidence = searchRequest.evidenceMode === "current";
  const halfWidth = Math.max(0, body.width) / 2;
  const boundedBody = body.width > 0 && body.height > 0 &&
    (Math.ceil(body.width) + 2) ** 2 * (Math.ceil(body.height) + 2) <= resolveLandLimits().maxCandidateCells;
  const canCalibrate = request.calibrate === true && boundedBody;
  const canStartPreflight = () => canContinue() &&
    (maxSurfaceReads === undefined || uniqueCells.size < maxSurfaceReads);
  const canReadPreflight = (x: number, y: number, z: number) =>
    canContinue() && uniqueCells.tryAdd(dim, x, y, z, maxSurfaceReads);
  let calibration: MinecraftRouteTransition | undefined;
  let preflightSurfaceReads = 0;
  const preflightCell = (x: number, y: number, z: number): SpatialCellView =>
    canReadPreflight(x, y, z) ? runtime.map.cellAt(dim, x, y, z) : { observed: false };
  const modes = new Set(request.allowed ?? ["walk", "step", "drop"]);
  const walk = modes.has("walk");
  const remembered = !currentEvidence;
  const rise = modes.has("step") ? MAX_STEP_RISE : walk ? MAX_WALK_SURFACE_DELTA : 0;
  const fall = modes.has("drop") ? LAND_SEARCH_MAX_DROP : walk ? MAX_WALK_SURFACE_DELTA : 0;
  const geometry = resolveLandLimits(searchRequest.geometryLimits);
  const jumpRange = modes.has("jump") && request.rules.jumpModel !== undefined
    ? Math.floor(geometry.maxJumpDistance + GATE_EPS) : 1;
  const reversePrecheck = (
    snapped: MinecraftRouteVec3 | undefined,
    latticeOrigin: MinecraftRouteVec3
  ) => {
    const started = clock();
    const maxEdges = Math.min(budget.maxEdges ?? Infinity, MAX_PRECHECK_NODES * 24);
    const maxSections = budget.maxSections ?? 1024;
    const radius = arrival.radius ?? 0;
    const horizontal = searchRequest.goalMetric === "horizontal" && !(arrival.kind === "exact" && snapped !== undefined);
    const cellNear = landArrival.kind === "near" && landArrival.coordinates === "cell";
    const goal = (arrival.kind === "exact" ? snapped : undefined) ?? (exactCell ? onLattice(latticeOrigin) : target);
    const alternateGoal = arrival.kind === "near" ? snapped : undefined;
    if (horizontal && (minY === undefined || maxY === undefined || maxY - minY > 10)) return;
    if (arrival.kind === "exact" &&
        [goal.x - latticeOrigin.x, goal.z - latticeOrigin.z]
          .some(delta => Math.abs(delta - Math.round(delta)) > GATE_EPS)) return;
    const distance = (point: MinecraftRouteVec3, flat = horizontal) => {
      const coordinate = cellNear ? Math.floor : (value: number) => value;
      return Math.hypot(
        coordinate(point.x) - coordinate(goal.x), flat ? 0 : coordinate(point.y) - coordinate(goal.y),
        coordinate(point.z) - coordinate(goal.z)
      );
    };
    const onGoal = (point: MinecraftRouteVec3, exact: MinecraftRouteVec3, flat = false) =>
      Math.abs(point.x - exact.x) <= GATE_EPS && Math.abs(point.z - exact.z) <= GATE_EPS &&
      (flat || Math.abs(point.y - exact.y) <= GATE_EPS);
    const matchesAnyStart = (point: MinecraftRouteVec3) =>
      onGoal(point, latticeOrigin) || onGoal(point, bodyFeet);
    if (distance(latticeOrigin) <= radius + GATE_EPS ||
        distance(bodyFeet) <= radius + GATE_EPS ||
        (arrival.kind === "exact" && (onGoal(latticeOrigin, goal, horizontal) || onGoal(bodyFeet, goal, horizontal))) ||
        routeTargetDistance(latticeOrigin, target, arrival, searchRequest.goalMetric) <= radius + GATE_EPS ||
        routeTargetDistance(bodyFeet, target, arrival, searchRequest.goalMetric) <= radius + GATE_EPS ||
        (alternateGoal !== undefined && (onGoal(latticeOrigin, alternateGoal) || onGoal(bodyFeet, alternateGoal)))) return;

    const view = createSearchMapView(runtime.map, dim, baseSection.cx, baseSection.cz,
      baseSection.sy, uniqueCells, Math.min(maxSurfaceReads ?? Infinity, uniqueCells.size + MAX_PRECHECK_READS));
    const sections = new Set<string>();
    const map = Object.assign(Object.create(view.map) as SpatialMap, {
      sectionRef(readDim: string, x: number, y: number, z: number) {
        sections.add(sectionId(sectionKeyOf(readDim, x, y, z)));
        return sections.size <= maxSections ? view.map.sectionRef(readDim, x, y, z) : null;
      },
    });
    let ambiguous = false;
    const checkClimbable = modes.has("ladder") && stanceRules.climbProvider !== undefined;
    const readObserved = neighborRead(runtime, (x, y, z) => {
      const { lx, ly, lz } = blockToSection(x, y, z);
      const evidence = map.sectionRef(dim, x, y, z)?.evidence.get(cellIndex(lx, ly, lz));
      return evidence === undefined ? undefined : { observed: true, evidence };
    }, remembered);
    const read: NeighborRead = {
      cell(x, y, z) {
        const cell = readObserved.cell(x, y, z);
        if (cell.kind !== "observed") ambiguous = true;
        return cell;
      },
    };
    const shapes = new Map<string, Extract<ReturnType<typeof stanceRules.shapeProvider.resolve>,
      { kind: "shape" }>["shape"]>();
    const shapeAt = ({ x, y, z }: MinecraftRouteVec3) => {
      if (ambiguous) return;
      const key = `${x},${y},${z}`;
      const cached = shapes.get(key);
      if (cached !== undefined) return cached;
      const cell = read.cell(x, y, z);
      const result = cell.kind === "observed" ? stanceRules.shapeProvider.resolve(cell.state, cell.pos, read) : null;
      if (ambiguous || result?.kind !== "shape") {
        ambiguous = true;
        return;
      }
      if (checkClimbable && cell.kind === "observed") {
        const climb = stanceRules.climbProvider!.resolve(
          { state: cell.state, cell: cell.pos, body: searchRequest.body },
          read
        );
        if (ambiguous || climb.kind !== "regions" || climb.regions.length > 0) {
          ambiguous = true;
          return;
        }
      }
      shapes.set(key, result.shape);
      return result.shape;
    };
    function* surfaces(column: MinecraftRouteVec3, low: number, high: number) {
      const bounds = gateBodyAabb(column, halfWidth, 0);
      for (const cell of cellsInGateAabb({
        ...bounds, minY: Math.floor(low - GATE_EPS), maxY: Math.floor(high + GATE_EPS) + 1,
      })) {
        const shape = shapeAt(cell);
        if (shape === undefined) return;
        for (const face of shape.supportFaces) {
          const y = cell.y + face.top;
          if (y >= low - GATE_EPS && y <= high + GATE_EPS &&
              overlapsFootprint(column, halfWidth, cell, face)) yield y;
        }
      }
    }
    const occupiedAt = (feet: MinecraftRouteVec3) => {
      const bounds = gateBodyAabb(feet, halfWidth, body.height);
      let blocker: MinecraftRouteVec3 | undefined;
      for (const cell of cellsInGateAabb(bounds)) {
        const shape = shapeAt(cell);
        if (shape === undefined) return;
        if (shape.boxes.some(box => cell.y + box.maxY > bounds.minY + GATE_EPS &&
            cell.y + box.minY < bounds.maxY - GATE_EPS && overlapsFootprint(feet, halfWidth, cell, box))) {
          blocker ??= cell;
        }
      }
      return blocker;
    };
    const queue: MinecraftRouteVec3[] = [];
    const seen = new Set<string>();
    // Match the backend's normalized lateral calculation at the corridor boundary.
    const bearing = searchRequest.corridor?.bearing;
    const length = bearing === undefined ? 1 : Math.hypot(bearing.x, bearing.z);
    const ux = (bearing?.x ?? 0) / length;
    const uz = (bearing?.z ?? 0) / length;
    const withinCorridor = (point: MinecraftRouteVec3) => corridor === undefined ||
      (Math.abs((point.x - corridor.origin.x) * uz - (point.z - corridor.origin.z) * ux) <=
        corridor.maxLateral + GATE_EPS && alongEdgePolicy?.evaluate({ to: point }).allow !== false);
    const keyOf = ({ x, y, z }: MinecraftRouteVec3) =>
      `${Math.round(x - latticeOrigin.x)},${y},${Math.round(z - latticeOrigin.z)}`;
    const enqueue = (point: MinecraftRouteVec3) => {
      if (matchesAnyStart(point)) ambiguous = true;
      const key = keyOf(point);
      if (seen.has(key)) return;
      seen.add(key);
      queue.push(point);
    };
    const stopped = () => ambiguous || view.budgetExhausted || view.mutatedDuringSearch ||
      sections.size > maxSections || queue.length > MAX_PRECHECK_NODES || !canContinue() ||
      clock() - started >= (budget.maxSearchMs ?? 1500);
    const lattice = onLattice(latticeOrigin);
    let boundary: RawRouteBoundary | undefined;
    let goalBlockedCell: MinecraftRouteVec3 | undefined;
    let edges = 0;
    let corridorSkipped = 0;
    let precheckDescentRejected = false;
    let precheckAscentRejected = false;
    try {
      // An XZ-only arrival needs an explicit, small elevation interval to
      // prove that every possible standable goal has been considered.
      // A near request can retry without snapping, so include both goal sets.
      const span = Math.ceil(radius) + 1;
      for (let dx = -span; dx <= span; dx += 1) {
        for (let dz = -span; dz <= span; dz += 1) {
          const column = { x: lattice.x + dx, y: goal.y, z: lattice.z + dz };
          const lateral = distance(column, true);
          const inGoalColumn = arrival.kind === "exact"
            ? onGoal(column, goal, true) : lateral <= radius + GATE_EPS;
          const inSnappedColumn = alternateGoal !== undefined && onGoal(column, alternateGoal, true);
          if (!inGoalColumn && !inSnappedColumn) continue;
          const vertical = Math.sqrt(Math.max(0, (radius + GATE_EPS) ** 2 - lateral ** 2));
          const dy = Math.floor(vertical + GATE_EPS);
          const low = horizontal ? (minY ?? goal.y) - GATE_EPS : cellNear ? Math.floor(goal.y) - dy : goal.y - vertical;
          const high = horizontal ? (maxY ?? goal.y) + GATE_EPS : cellNear
            ? Math.floor(goal.y) + dy + 1 - 2 * GATE_EPS : goal.y + vertical;
          const heights = [...new Set(surfaces(column, low, high))];
          if (alternateGoal !== undefined && inSnappedColumn) {
            heights.push(...surfaces(column, alternateGoal.y, alternateGoal.y));
          }
          if (stopped()) return;
          for (const y of heights) {
            const feet = { ...column, y };
            const reached = arrival.kind === "exact" ? onGoal(feet, goal, horizontal) : distance(feet) <= radius + GATE_EPS;
            if (reached || (alternateGoal !== undefined && onGoal(feet, alternateGoal))) {
              const blocker = occupiedAt(feet);
              if (stopped()) return;
              if (blocker !== undefined) {
                goalBlockedCell ??= blocker;
              } else if (!withinElevation(feet)) {
                if (minY !== undefined && feet.y < minY - GATE_EPS) precheckDescentRejected = true;
                if (maxY !== undefined && feet.y > maxY + GATE_EPS) precheckAscentRejected = true;
              } else if (withinCorridor(feet)) {
                enqueue(feet);
              } else {
                corridorSkipped += 1;
              }
            }
            if (stopped()) return;
          }
        }
      }
      if (queue.length === 0) {
        // A tiny continuous `near` radius (< 1 block) can fall strictly between
        // points of an off-center lattice even on open ground; only prove
        // unreachability from an empty goal queue when the lattice covers the
        // arrival region.
        const latticeCoversArrival =
          arrival.kind === "exact" || cellNear || radius >= 1;
        if (stopped() || !latticeCoversArrival) return;
        return {
          nodes: 0,
          edges: 0,
          sections: sections.size,
          corridorSkipped,
          elevationRejected:
            precheckDescentRejected || precheckAscentRejected
              ? Object.freeze({ descent: precheckDescentRejected, ascent: precheckAscentRejected })
              : undefined,
          durationMs: Math.max(0, clock() - started),
          boundary: goalBlockedCell === undefined
            ? undefined
            : {
                from: goal,
                to: goal,
                status: "BLOCKED" as const,
                reason: "no standable cells inside target arrival region",
                evidenceCells: [goalBlockedCell],
              },
        };
      }

      const offsets = [
        ...LAND_CARDINAL_OFFSETS,
        ...(walk && !remembered ? [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const : []),
        ...Array.from({ length: Math.max(0, jumpRange - 1) }, (_, i) => i + 2)
          .flatMap(distance => LAND_CARDINAL_OFFSETS.map(([dx, dz]) => [dx * distance, dz * distance] as const)),
      ];
      for (let i = 0; i < queue.length; i += 1) {
        const to = queue[i]!;
        for (const [dx, dz] of offsets) {
          const fromColumn = { x: to.x - dx, y: to.y, z: to.z - dz };
          const jump = Math.abs(dx) > 1 || Math.abs(dz) > 1;
          // Jumps are always flat (from.y === to.y); skip horizontal jump spans
          // outside the active jump model (e.g. 3-4 blocks for a 1-2 block model)
          // before touching distant columns or aborting on UNSUPPORTED.
          if (jump && stanceRules.jumpModel !== undefined) {
            const jumpCheck = stanceRules.jumpModel.resolve({
              from: fromColumn,
              to,
              body: { ...searchRequest.body, feet: fromColumn },
            });
            if (jumpCheck.kind === "unsupported") continue;
          }
          const flat = jump || (dx !== 0 && dz !== 0);
          const low = to.y - (flat ? 0 : rise);
          const high = to.y + (flat ? 0 : fall);
          // The initial stance can lie outside the destination Y/along limits.
          if ((Math.abs(latticeOrigin.x - fromColumn.x) <= GATE_EPS &&
               Math.abs(latticeOrigin.z - fromColumn.z) <= GATE_EPS &&
               latticeOrigin.y >= low - GATE_EPS && latticeOrigin.y <= high + GATE_EPS) ||
              (Math.abs(bodyFeet.x - fromColumn.x) <= GATE_EPS &&
               Math.abs(bodyFeet.z - fromColumn.z) <= GATE_EPS &&
               bodyFeet.y >= low - GATE_EPS && bodyFeet.y <= high + GATE_EPS)) return;
          if (!withinCorridor(fromColumn)) {
            corridorSkipped += 1;
            continue;
          }
          for (const y of new Set(surfaces(fromColumn, low, high))) {
            const from = { ...fromColumn, y };
            if (minY !== undefined && from.y < minY - GATE_EPS) {
              precheckDescentRejected = true;
              continue;
            }
            if (maxY !== undefined && from.y > maxY + GATE_EPS) {
              precheckAscentRejected = true;
              continue;
            }
            if (seen.has(keyOf(from))) continue;
            const dy = to.y - y;
            const kind = jump ? "jump" : Math.abs(dy) <= GATE_EPS ? "walk" : dy > 0 ? "step" : "drop";
            if (!modes.has(kind) && !(walk && isMicroElevation({ kind, from, to }))) continue;
            const blocker = occupiedAt(from);
            if (stopped()) return;
            if (blocker !== undefined) {
              boundary ??= { from, to, status: "BLOCKED", reason: "collision at predecessor stance", evidenceCells: [blocker] };
              continue;
            }
            if (edges >= maxEdges) return;
            edges += 1;
            // Forward policy also checks fluids, portal reentry, and headroom.
            // Leaving those restrictions to A* gives the proof a superset of its edges.
            const scope = { worldId: runtime.map.worldId, dim, sessionId: runtime.sessionId,
              body: { ...searchRequest.body, feet: from } };
            if (kind === "walk") {
              const query: StepQuery = { ...scope, mode: "walk",
                direction: dx === 0 ? { axis: "z", sign: dz < 0 ? -1 : 1 } : { axis: "x", sign: dx < 0 ? -1 : 1 } };
              const evaluation = remembered || flat
                ? evaluateWalkTo(map, query, to, stanceRules.shapeProvider, now, { remembered })
                : evaluateWalkStep(map, query, stanceRules.shapeProvider, now);
              if (evaluation.status === "OPEN") enqueue(from);
              else if (evaluation.status === "BLOCKED") {
                boundary ??= { from, to, status: "BLOCKED", reason: evaluation.reason ?? "walk geometry blocked",
                  evidenceCells: evaluation.problem?.cells };
              } else return;
            } else {
              const evaluation = evaluateLandTransition(map, { ...scope, transition: { kind, from, to } },
                stanceRules, now, geometry);
              if (evaluation.status === "OPEN") enqueue(from);
              else if (evaluation.status === "BLOCKED" &&
                  evaluation.reasons.every(reason => reason.kind === "collision" || reason.kind === "missing_support")) {
                boundary ??= { from, to, status: "BLOCKED", reason: evaluation.reason?.detail ?? "land transition blocked",
                  evidenceCells: evaluation.reason?.cells };
              } else return;
            }
            if (stopped()) return;
          }
          if (stopped()) return;
        }
      }
      if (stopped()) return;
      return {
        nodes: queue.length,
        edges,
        sections: sections.size,
        corridorSkipped,
        elevationRejected:
          precheckDescentRejected || precheckAscentRejected
            ? Object.freeze({ descent: precheckDescentRejected, ascent: precheckAscentRejected })
            : undefined,
        durationMs: Math.max(0, clock() - started),
        boundary,
      };
    } finally {
      view.dispose();
    }
  };
  let result: Awaited<ReturnType<typeof run>>;
  try {
    if (canStartPreflight() && body.width > 0 && body.width <= 1 &&
        hasFractionalSupportHeight(bodyFeet)) {
      if (maxPrepareSections > 0) {
        const supportSections = [...stanceSupportCells(bodyFeet, halfWidth)]
          .map(cell => sectionKeyOf(dim, cell.x, cell.y, cell.z));
        await prepare(supportSections, true);
      }
      stanceRules = rulesWithStanceSupport(runtime, bodyFeet, halfWidth, request.rules, preflightCell, !currentEvidence);
    }
    const hasStanceSupportOverride = stanceRules !== request.rules;
    const inClimbableSuspension =
      !hasStanceSupportOverride &&
      canStartPreflight() &&
      body.width > 0 &&
      body.width <= 1 &&
      hasFractionalSupportHeight(bodyFeet) &&
      isClimbableSuspension(
        runtime,
        bodyFeet,
        halfWidth,
        body,
        stanceRules,
        preflightCell,
        !currentEvidence
      );
    if (canStartPreflight() && body.width > 0 && body.width <= 1 && body.height > 0) {
      if (maxPrepareSections > 0) {
        const portalSections = [...cellsInGateAabb(gateBodyAabb(bodyFeet, halfWidth, body.height))]
          .map((cell) => sectionKeyOf(dim, cell.x, cell.y, cell.z));
        await prepare(portalSections, true);
      }
      const portalExit = rulesWithStancePortalExit(
        runtime,
        bodyFeet,
        halfWidth,
        body.height,
        stanceRules,
        preflightCell,
        !currentEvidence
      );
      stanceRules = portalExit.rules;
      occupiedPortalCells = portalExit.occupiedPortalCells;
    }
    const mayWalk = request.allowed === undefined || request.allowed.includes("walk");
    const mayDismount = hasStanceSupportOverride &&
      (request.allowed === undefined || request.allowed.includes("drop"));
    const mayClimbDismount = inClimbableSuspension && modes.has("ladder");
    const localExact = arrival.kind === "exact" &&
      Math.hypot(target.x - bodyFeet.x, target.z - bodyFeet.z) <= 1.05 &&
      Math.abs(target.y - bodyFeet.y) <= 0.15;
    if (
      canCalibrate && canStartPreflight() && (!localExact || exactCell) &&
      !(arrival.kind === "exact" && !exactCell && awayFromCenter(target, 1e-6)) &&
      (awayFromCenter(bodyFeet, MIN_SUBCELL_CENTERING_STEP) || mayClimbDismount) &&
      (mayWalk || mayDismount || mayClimbDismount) &&
      (budget.maxRoutePoints ?? 2048) > 1 &&
      insideCorridor(bodyFeet) && withinElevation(bodyFeet)
    ) {
      if (maxPrepareSections > 0) {
        await prepare(sectionsAround(dim, bodyFeet, bodyFeet, Math.min(4, maxPrepareSections)), true);
      }
      const homeX = Math.floor(bodyFeet.x);
      const homeZ = Math.floor(bodyFeet.z);
      const straddleRange = 0.5 + halfWidth - GATE_EPS;
      const centers = [];
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const x = homeX + dx + 0.5;
          const z = homeZ + dz + 0.5;
          if (Math.abs(x - bodyFeet.x) >= straddleRange || Math.abs(z - bodyFeet.z) >= straddleRange) continue;
          centers.push({ x, y: bodyFeet.y, z, home: dx === 0 && dz === 0, cost: Math.hypot(x - bodyFeet.x, z - bodyFeet.z) });
        }
      }
      centers.sort((a, b) => Number(b.home) - Number(a.home) || a.cost - b.cost);
      const read = cachedCellReader(runtime.map, dim, bodyFeet);
      const readGateCell = (x: number, y: number, z: number): SpatialCellView =>
        canReadPreflight(x, y, z) ? read(x, y, z) : { observed: false };
      const walkMap = Object.assign(Object.create(runtime.map) as SpatialMap, {
        sectionRef: (dimension: string, x: number, y: number, z: number): SpatialSectionRef => {
          if (!canReadPreflight(x, y, z)) return null;
          const section = runtime.map.sectionRef(dimension, x, y, z);
          if (section === null) return null;
          const { cx, cz, sy } = section.key;
          // The walk evaluator caches Section refs and reads individual cells from evidence.
          const get = (index: number) =>
            canReadPreflight(cx * 16 + (index & 15), sy * 16 + (index >> 8), cz * 16 + ((index >> 4) & 15))
              ? section.evidence.get(index)
              : undefined;
          return {
            ...section,
            evidence: new Proxy(section.evidence, {
              get(source, property) {
                if (property === "get") return get;
                const member: unknown = Reflect.get(source, property, source);
                return typeof member === "function" ? member.bind(source) : member;
              },
            }),
          };
        },
      });
      const readStance = neighborRead(runtime, readGateCell, !currentEvidence);
      for (const { x, y, z, cost } of mayWalk && awayFromCenter(bodyFeet, MIN_SUBCELL_CENTERING_STEP) ? centers : []) {
        const to = { x, y, z };
        if (!canStartPreflight()) break;
        if (!insideCorridor(to)) continue;
        if (isAvoidedEdge({ from: bodyFeet, to, kind: "walk" })) continue;
        if (
          occupiedPortalCells.size > 0 &&
          bodyOverlapsCells(to, halfWidth, body.height, occupiedPortalCells)
        ) continue;
        // The temporary start support is not a standable centering destination.
        if (hasStanceSupportOverride && ![...supportCells(to, halfWidth)].some(cell => {
          const view = readStance.cell(cell.x, cell.y, cell.z);
          if (view.kind !== "observed") return false;
          const shape = request.rules.shapeProvider.resolve(view.state, view.pos, readStance);
          return shape.kind === "shape" && shape.shape.supportFaces.some(face =>
            Math.abs(cell.y + face.top - to.y) <= GATE_EPS && overlapsFootprint(to, halfWidth, cell, face));
        })) continue;
        if (currentEvidence && evidenceGate(runtime, dim, "walk", bodyFeet, to, now,
          body.width, body.height, stanceRules.shapeProvider, readGateCell) !== null) continue;
        const dx = x - bodyFeet.x;
        const dz = z - bodyFeet.z;
        const evaluation = evaluateWalkTo(walkMap, {
          worldId: searchRequest.worldId, dim, sessionId: runtime.sessionId,
          body: searchRequest.body, mode: "walk",
          direction: Math.abs(dx) >= Math.abs(dz)
            ? { axis: "x", sign: dx >= 0 ? 1 : -1 }
            : { axis: "z", sign: dz >= 0 ? 1 : -1 },
        }, to, stanceRules.shapeProvider, now, { remembered: !currentEvidence });
        if (
          evaluation.status === "OPEN" &&
          canContinue() &&
          disallowedFluidHazard(
            bodyFeet,
            to,
            evaluation.hazards,
            halfWidth,
            body.height,
            readGateCell,
            "walk"
          ) === null
        ) {
          calibration = {
            kind: "walk",
            from: bodyFeet,
            to,
            cost,
            hazards: (evaluation.hazards ?? []).map(mapHazard),
          };
          break;
        }
      }
      if (calibration === undefined && mayDismount) {
        const readCurrent = neighborRead(runtime, readGateCell);
        const lowerY = bodyFeet.y - MAX_FENCE_DISMOUNT_DROP;
        for (const { x, z, cost } of centers) {
          if (!canStartPreflight()) break;
          const cx = Math.floor(x);
          const cz = Math.floor(z);
          const heights = new Set<number>();
          for (let y = Math.floor(lowerY - GATE_EPS); y <= Math.floor(bodyFeet.y); y += 1) {
            const cell = readCurrent.cell(cx, y, cz);
            if (cell.kind !== "observed") continue;
            const shape = request.rules.shapeProvider.resolve(cell.state, cell.pos, readCurrent);
            if (shape.kind !== "shape") continue;
            for (const face of shape.shape.supportFaces) {
              if (overlapsFootprint({ x, y, z }, halfWidth, cell.pos, face)) heights.add(y + face.top);
            }
          }
          for (const y of [...heights].sort((a, b) => b - a)) {
            if (!canStartPreflight()) break;
            const to = { x, y, z };
            const edge = { kind: "drop" as const, from: bodyFeet, to };
            if (
              !isSubCellDropGeometry(bodyFeet, to) ||
              isAvoidedEdge(edge) ||
              !withinElevation(to) ||
              !insideCorridor(to) ||
              (occupiedPortalCells.size > 0 &&
                bodyOverlapsCells(to, halfWidth, body.height, occupiedPortalCells))
            ) continue;
            const verdict = evaluateSubCellDrop(runtime, dim, bodyFeet, to, now, body.width, body.height,
              stanceRules.shapeProvider, readGateCell, null);
            if (verdict.status === "OPEN" && canContinue()) {
              calibration = { ...edge, cost: cost + bodyFeet.y - y, hazards: verdict.hazards };
              break;
            }
          }
          if (calibration !== undefined) break;
        }
      }
      if (calibration === undefined && mayClimbDismount) {
        const readClimb = neighborRead(runtime, readGateCell, !currentEvidence);
        const lowerY = Math.floor(bodyFeet.y) - 1;
        for (const { x, z, cost } of centers) {
          if (!canStartPreflight()) break;
          const cx = Math.floor(x);
          const cz = Math.floor(z);
          const heights = new Set<number>();
          for (let y = lowerY; y <= Math.floor(bodyFeet.y); y += 1) {
            const cell = readClimb.cell(cx, y, cz);
            if (cell.kind !== "observed") continue;
            const shape = request.rules.shapeProvider.resolve(cell.state, cell.pos, readClimb);
            if (shape.kind !== "shape") continue;
            for (const face of shape.shape.supportFaces) {
              const surfaceY = y + face.top;
              if (surfaceY < bodyFeet.y - 0.05 && overlapsFootprint({ x, y, z }, halfWidth, cell.pos, face)) {
                heights.add(surfaceY);
              }
            }
          }
          for (const y of [...heights].sort((a, b) => b - a)) {
            if (!canStartPreflight()) break;
            const to = { x, y, z };
            const edge = { kind: "ladder" as const, from: bodyFeet, to };
            if (
              !isSubCellClimbDismountGeometry(bodyFeet, to) ||
              isAvoidedEdge(edge) ||
              !withinElevation(to) ||
              !insideCorridor(to) ||
              (occupiedPortalCells.size > 0 &&
                bodyOverlapsCells(to, halfWidth, body.height, occupiedPortalCells))
            ) continue;
            const verdict = evaluateSubCellClimbDismount(
              runtime,
              dim,
              bodyFeet,
              to,
              now,
              body.width,
              body.height,
              stanceRules,
              readGateCell,
              null,
              !currentEvidence
            );
            if (verdict.status === "OPEN" && canContinue()) {
              calibration = { ...edge, cost: cost + bodyFeet.y - y, hazards: verdict.hazards };
              break;
            }
          }
          if (calibration !== undefined) break;
        }
      }
    }
    const radius = arrival.radius ?? 0;
    const allowSurfaceSnap = boundedBody && (exactCell || Number.isInteger(target.y));
    const scanNear = canCalibrate && arrival.kind === "near" && radius > 0;
    const horizontalRange = scanNear ? Math.min(8, Math.ceil(radius) + 1) : 0;
    const verticalRange = scanNear
      ? searchRequest.goalMetric === "horizontal" ? 8 : Math.min(6, Math.ceil(radius) + 2)
      : 0;
    if (scanNear && maxPrepareSections > 0 && canStartPreflight()) {
      const latticeTarget = onLattice(calibration?.to ?? bodyFeet);
      const bounds = gateBodyAabb(latticeTarget, halfWidth, body.height);
      const lower = blockToSection(Math.floor(bounds.minX + GATE_EPS) - horizontalRange,
        Math.floor(target.y) - verticalRange - 1, Math.floor(bounds.minZ + GATE_EPS) - horizontalRange);
      const upper = blockToSection(Math.floor(bounds.maxX - GATE_EPS) + horizontalRange,
        Math.floor(target.y) + verticalRange + Math.max(2, Math.ceil(body.height)),
        Math.floor(bounds.maxZ - GATE_EPS) + horizontalRange);
      const sections: MinecraftRouteSectionKey[] = [];
      for (let dx = 0; dx <= upper.cx - lower.cx; dx += 1) {
        for (let dz = 0; dz <= upper.cz - lower.cz; dz += 1) {
          for (let dy = 0; dy <= upper.sy - lower.sy; dy += 1) {
            sections.push({ dim, cx: lower.cx + dx, cz: lower.cz + dz, sy: lower.sy + dy });
          }
        }
      }
      const center = blockToSection(Math.floor(target.x), Math.floor(target.y), Math.floor(target.z));
      const distance = (section: MinecraftRouteSectionKey) =>
        Math.abs(section.cx - center.cx) + Math.abs(section.sy - center.sy) + Math.abs(section.cz - center.cz);
      sections.sort((a, b) => distance(a) - distance(b));
      await prepare(sections.slice(0, Math.min(16, maxPrepareSections)), true);
    }

    // Walk-calibrated starts can use two lattices, so both lattices must prove
    // unreachable. Climbable enclosures abort inside `reversePrecheck` when any
    // observed climbable block is encountered, leaving active ladders to A*.
    const mayPrecheck = (calibration === undefined || calibration.kind === "walk") && boundedBody &&
      radius <= 5 && (budget.maxNodes === undefined || budget.maxNodes >= 128) &&
      jumpRange <= MAX_PRECHECK_NODES &&
      !needsSurfaceArrival(bodyFeet) &&
      (searchRequest.goalMetric === "3d" || (searchRequest.goalMetric === "horizontal" &&
        minY !== undefined && maxY !== undefined && maxY - minY <= 10 &&
        Math.max(Math.abs(minY), Math.abs(maxY)) < Number.MAX_SAFE_INTEGER / 2)) &&
      routeTargetDistance(bodyFeet, target, arrival, searchRequest.goalMetric) > radius + GATE_EPS &&
      [bodyFeet, target].every(point => [point.x, point.y, point.z]
        .every(value => Math.abs(value) < Number.MAX_SAFE_INTEGER / 2)) &&
      // The backend still owns validation of its request options.
      (searchRequest.evidenceMode === "current" || searchRequest.evidenceMode === "remembered") &&
      (landArrival.kind === "exact" || landArrival.coordinates === "continuous" || landArrival.coordinates === "cell") &&
      stanceRules.shapeProvider.version.length > 0 &&
      [...modes].every(mode => mode === "walk" || mode === "step" || mode === "drop" || mode === "jump" || mode === "ladder") &&
      [budget.maxNodes, budget.maxEdges, budget.maxSections, budget.maxBoundaries, budget.maxRoutePoints]
        .every(value => value === undefined || (Number.isSafeInteger(value) && value > 0)) &&
      [budget.maxSearchMs, budget.deadlineMs, now]
        .every(value => value === undefined || Number.isFinite(value)) &&
      (budget.maxSearchMs === undefined || budget.maxSearchMs > 0);
    const targetSection = mayPrecheck
      ? sectionKeyOf(dim, Math.floor(target.x), Math.floor(target.y), Math.floor(target.z))
      : undefined;
    // Speculative loading uses the owner's capacity-aware batch preparation.
    if (targetSection !== undefined && runtime.prepareBatch !== undefined &&
        maxPrepareSections > 16 && canStartPreflight()) {
      const extent = radius + Math.max(1, jumpRange) + halfWidth;
      const lower = blockToSection(Math.floor(target.x - extent),
        Math.floor((searchRequest.goalMetric === "horizontal" ? minY ?? target.y : target.y - radius) - rise - 2),
        Math.floor(target.z - extent));
      const upper = blockToSection(Math.floor(target.x + extent),
        Math.floor((searchRequest.goalMetric === "horizontal" ? maxY ?? target.y : target.y + radius) + fall + body.height + 1),
        Math.floor(target.z + extent));
      const sections = [];
      for (let cx = lower.cx; cx <= upper.cx; cx += 1) {
        for (let cz = lower.cz; cz <= upper.cz; cz += 1) {
          for (let sy = lower.sy; sy <= upper.sy; sy += 1) sections.push({ dim, cx, cz, sy });
        }
      }
      const distance = ({ cx, cz, sy }: MinecraftRouteSectionKey) =>
        Math.abs(cx - targetSection.cx) + Math.abs(cz - targetSection.cz) + Math.abs(sy - targetSection.sy);
      // Preserve most of the preparation budget for the forward corridor and retries.
      await prepare(sections.sort((a, b) => distance(a) - distance(b)), true,
        Math.min(16, Math.floor((maxPrepareSections - totalPreparedRequested) / 5)));
    }

    const snapVerticalLimit = !exactCell && arrival.kind === "near" && searchRequest.goalMetric === "3d"
      ? Math.max(FEET_CELL_SURFACE_TOLERANCE, radius) + GATE_EPS
      : Number.POSITIVE_INFINITY;
    preflightSurfaceReads = uniqueCells.size;
    const snapTarget = (start: MinecraftRouteVec3) => {
      if (!(allowSurfaceSnap || scanNear) || !canStartPreflight()) return undefined;
      const latticeTarget = arrival.kind === "exact" && !exactCell ? target : onLattice(start);
      const readsBefore = uniqueCells.size;
      const withinLimits = (point: MinecraftRouteVec3) => withinElevation(point) && insideCorridor(point) &&
        Math.abs(point.y - target.y) <= snapVerticalLimit &&
        (arrival.kind === "exact" ||
          routeTargetDistance(point, target, arrival, "horizontal") <= radius + GATE_EPS);
      const accepts = (point: MinecraftRouteVec3) =>
        routeTargetDistance(point, target, arrival, searchRequest.goalMetric) <= radius + GATE_EPS &&
        withinLimits(point);
      const read = cachedCellReader(runtime.map, dim, target);
      const standable = snapStandableTarget(target, latticeTarget, halfWidth, body.height, horizontalRange, verticalRange,
        allowSurfaceSnap, exactCell, withinLimits,
        neighborRead(runtime, (x, y, z) =>
          canReadPreflight(x, y, z) ? read(x, y, z) : undefined,
        !currentEvidence),
        request.rules.shapeProvider,
        accepts,
        () => !canStartPreflight()
      );
      preflightSurfaceReads += uniqueCells.size - readsBefore;
      return canContinue() ? standable : undefined;
    };
    // Keep the measured lattice for shallow routes that already pass. A short
    // correction is also a fallback on elevation and near-target searches.
    const alreadyArrived = calibration?.kind === "drop" && !needsSurfaceArrival(bodyFeet) &&
      routeTargetDistance(bodyFeet, exactCell ? onLattice(bodyFeet) : target, arrival, searchRequest.goalMetric) <=
        (arrival.radius ?? 0) + GATE_EPS;
    const homeDismount = (calibration?.kind === "drop" || calibration?.kind === "ladder") &&
      Math.floor(calibration.to.x) === Math.floor(bodyFeet.x) &&
      Math.floor(calibration.to.z) === Math.floor(bodyFeet.z);
    const climbDismount = calibration?.kind === "ladder";
    const rawFirst = alreadyArrived || (!homeDismount && !climbDismount &&
      ((calibration !== undefined && !awayFromCenter(bodyFeet, 0.05)) ||
        (Math.abs(target.y - bodyFeet.y) < 4 &&
          (exactCell || arrival.coordinates === "cell" || (corridor !== undefined && request.goalMetric === "horizontal")))));
    const primary = rawFirst ? undefined : calibration;
    const alternative = rawFirst ? calibration : undefined;
    const primaryStart = primary?.to ?? bodyFeet;
    const secondaryStart = calibration === undefined ? undefined : (alternative?.to ?? bodyFeet);
    let snapped: MinecraftRouteVec3 | undefined;
    let snapScannedForPrecheck = false;
    if (avoidedEdges.size === 0 && targetSection !== undefined && runtime.map.sectionResidency(
      toBackendKey(runtime.map.worldId, targetSection).key
    ).residency === "resident" && canStartPreflight()) {
      snapped = snapTarget(primaryStart);
      snapScannedForPrecheck = true;
      const readsBefore = uniqueCells.size;
      const proofPrimary = reversePrecheck(snapped, primaryStart);
      let proof = proofPrimary;
      if (proofPrimary !== undefined && secondaryStart !== undefined &&
          (Math.abs(secondaryStart.x - primaryStart.x) > GATE_EPS ||
           Math.abs(secondaryStart.y - primaryStart.y) > GATE_EPS ||
           Math.abs(secondaryStart.z - primaryStart.z) > GATE_EPS)) {
        const snappedSecondary = snapTarget(secondaryStart);
        const proofSecondary = reversePrecheck(snappedSecondary, secondaryStart);
        if (proofSecondary === undefined) {
          proof = undefined;
        } else {
          const descent = Boolean(proofPrimary.elevationRejected?.descent || proofSecondary.elevationRejected?.descent);
          const ascent = Boolean(proofPrimary.elevationRejected?.ascent || proofSecondary.elevationRejected?.ascent);
          proof = {
            nodes: proofPrimary.nodes + proofSecondary.nodes,
            edges: proofPrimary.edges + proofSecondary.edges,
            sections: Math.max(proofPrimary.sections, proofSecondary.sections),
            corridorSkipped: proofPrimary.corridorSkipped + proofSecondary.corridorSkipped,
            elevationRejected: descent || ascent ? Object.freeze({ descent, ascent }) : undefined,
            durationMs: proofPrimary.durationMs + proofSecondary.durationMs,
            boundary: proofPrimary.boundary ?? proofSecondary.boundary,
          };
        }
      }
      preflightSurfaceReads += uniqueCells.size - readsBefore;
      if (proof !== undefined) {
        const remNodes = (budget.maxNodes ?? Infinity) - proof.nodes;
        const remEdges = (budget.maxEdges ?? Infinity) - proof.edges;
        const remReads = (budget.maxSurfaceReads ?? Infinity) - preflightSurfaceReads;
        const remMs = budget.deadlineMs === undefined ? (budget.maxSearchMs ?? 120) : budget.deadlineMs - clock();
        const forward = allowTrackedPrefix && proof.elevationRejected === undefined && canStartPreflight() &&
          remNodes >= 8 && remEdges >= 32 && remReads >= 32 && remMs >= 10
          ? await run(primary, snapped, {
              maxNodes: Math.min(2048, remNodes),
              maxEdges: Math.min(16384, remEdges),
              maxSurfaceReads: Math.min(32768, remReads),
              maxSearchMs: Math.min(120, remMs),
            })
          : undefined;
        const usableForward = forward !== undefined && !request.signal?.aborted && !concurrentInvalidated &&
          forward.status !== "CANCELLED" && forward.status !== "INVALIDATED";
        const forwardPrefix = usableForward ? forward.prefix : undefined;
        const forwardStats = forward?.stats;
        const reason = proof.elevationRejected?.descent
          ? "descent_limit"
          : proof.elevationRejected?.ascent
            ? "ascent_limit"
            : `target enclosure exhausted after ${proof.nodes} reverse nodes with no incoming legal route from the start`;
        return Object.freeze({
          status: "NO_PATH_IN_MEMORY",
          assurance: remembered ? "historical_geometry" : "geometry_only",
          evidenceMode: searchRequest.evidenceMode,
          executable: false,
          needsRevalidation: true,
          from: frozenPoint(bodyFeet),
          target: frozenPoint(target),
          arrival: Object.freeze({ ...landArrival }),
          goalMetric: searchRequest.goalMetric,
          points: Object.freeze([frozenPoint(bodyFeet)]),
          transitions: Object.freeze([]),
          cost: 0,
          boundaries: Object.freeze(proof.boundary === undefined ? [] : [mapBoundary(proof.boundary)]),
          prefix: forwardPrefix !== undefined && !forwardPrefix.atStart && forwardPrefix.transitions.length > 0
            ? mapPrefix(forwardPrefix, normalizeMicro)
            : null,
          corridorLimited: proof.corridorSkipped > 0,
          unavailableSections: Object.freeze([]),
          ...(proof.elevationRejected === undefined ? {} : { elevationRejected: proof.elevationRejected }),
          reason,
          budget: null,
          evaluatedAt: now,
          stats: mapStats({
            nodesReached: proof.nodes + (forwardStats?.nodesReached ?? 0),
            nodesExpanded: proof.nodes + (forwardStats?.nodesExpanded ?? 0),
            edgesEvaluated: proof.edges + (forwardStats?.edgesEvaluated ?? 0),
            surfaceReads: preflightSurfaceReads + (forwardStats?.surfaceReads ?? 0),
            sectionsRead: proof.sections + (forwardStats?.sectionsRead ?? 0),
            staleReads: 0,
            corridorSkipped: proof.corridorSkipped,
            boundariesTruncated: false,
            durationMs: proof.durationMs + (forwardStats?.durationMs ?? 0),
            yieldCount: forwardStats?.yieldCount ?? 0,
            maxSyncSliceMs: Math.max(proof.durationMs, forwardStats?.maxSyncSliceMs ?? 0),
          }),
          preparation,
          searches,
          deepestReachable: !usableForward || deepestReachable === null
            ? null
            : frozenPoint(deepestReachable),
        });
      }
    }
    let corridorPrepared = false;
    const dx = target.x - bodyFeet.x;
    const dz = target.z - bodyFeet.z;
    const horizontalRangeToTarget = Math.hypot(dx, dz);
    const preparationRemaining = maxPrepareSections - totalPreparedRequested;
    if (maxPrepareSections > 16 && preparationRemaining > 0 && horizontalRangeToTarget > 16 && canStartPreflight()) {
      // Reserve half of the preparation budget for vertical/lateral detours
      // discovered off the straight-line corridor during A* search.
      const prefetchCap = Math.max(1, Math.floor(preparationRemaining * 0.5));
      const minSy = Math.max(baseSection.sy - prefetchCap, Math.floor((Math.min(bodyFeet.y, target.y) - 8) / 16));
      const maxSy = Math.min(baseSection.sy + prefetchCap, Math.floor((Math.max(bodyFeet.y, target.y) + 8) / 16));
      const steps = Math.ceil(horizontalRangeToTarget / 16);
      const sections = new Map<string, MinecraftRouteSectionKey>();
      for (let i = 0; i <= Math.min(steps, prefetchCap) && canStartPreflight(); i += 1) {
        const fraction = i / steps;
        const cx = Math.floor((bodyFeet.x + fraction * dx) / 16);
        const cz = Math.floor((bodyFeet.z + fraction * dz) / 16);
        for (let ox = -1; ox <= 1; ox += 1) {
          for (let oz = -1; oz <= 1; oz += 1) {
            for (let oy = 0; oy <= maxSy - minSy; oy += 1) {
              const sy = minSy + oy;
              sections.set(`${cx + ox},${sy},${cz + oz}`, { dim, cx: cx + ox, sy, cz: cz + oz });
            }
          }
        }
      }
      const distance = ({ cx, sy, cz }: MinecraftRouteSectionKey) =>
        (cx - baseSection.cx) ** 2 + (sy - baseSection.sy) ** 2 + (cz - baseSection.cz) ** 2;
      if (canStartPreflight()) {
        corridorPrepared = await prepare([...sections.values()].sort((a, b) => distance(a) - distance(b)), true, prefetchCap);
      }
    }

    if (!snapScannedForPrecheck || corridorPrepared) snapped = snapTarget(primaryStart);
    type RetryPrefixSnapshot = {
      readonly prefix: RawTrackedPrefix;
      readonly sections: ReadonlyMap<
        string,
        {
          readonly dim: string;
          readonly cx: number;
          readonly cz: number;
          readonly sy: number;
          readonly generation: number;
        }
      >;
    };
    let bestRetryPrefix: RetryPrefixSnapshot | null = null;
    const nextRetryPrefix = (
      currentBest: RetryPrefixSnapshot | null,
      candidateResult: Awaited<ReturnType<typeof run>>,
      tracked: RawTrackedPrefix | undefined
    ): RetryPrefixSnapshot | null => {
      if (candidateResult.status === "CANCELLED" || candidateResult.status === "INVALIDATED") {
        return null;
      }
      const candidate = candidateResult.prefix ?? tracked;
      if (candidate === undefined || candidate.atStart || candidate.transitions.length === 0) {
        return currentBest;
      }
      if (
        currentBest !== null &&
        candidate.distanceToTarget >= currentBest.prefix.distanceToTarget - GATE_EPS
      ) {
        return currentBest;
      }
      const sections = new Map<
        string,
        { readonly dim: string; readonly cx: number; readonly cz: number; readonly sy: number; readonly generation: number }
      >();
      const recordSection = (bx: number, by: number, bz: number): void => {
        const { cx, cz, sy } = blockToSection(bx, by, bz);
        const key = `${dim}|${cx},${cz},${sy}`;
        if (!sections.has(key)) {
          sections.set(key, {
            dim,
            cx,
            cz,
            sy,
            generation: runtime.map.residencyGeneration(dim, cx, cz, sy),
          });
        }
      };
      const topDy = Math.ceil(body.height) + 1;
      for (const point of candidate.points) {
        const minX = Math.floor(point.x - bodyHalfWidth);
        const maxX = Math.floor(point.x + bodyHalfWidth);
        const minZ = Math.floor(point.z - bodyHalfWidth);
        const maxZ = Math.floor(point.z + bodyHalfWidth);
        const by = Math.floor(point.y);
        for (let bx = minX; bx <= maxX; bx += 1) {
          for (let bz = minZ; bz <= maxZ; bz += 1) {
            for (let dy = -1; dy <= topDy; dy += 1) {
              recordSection(bx, by + dy, bz);
            }
          }
        }
      }
      for (const transition of candidate.transitions) {
        const minY = Math.min(Math.floor(transition.from.y), Math.floor(transition.to.y)) - 1;
        const maxY = Math.max(Math.floor(transition.from.y), Math.floor(transition.to.y)) + topDy;
        const bx = Math.floor(transition.to.x);
        const bz = Math.floor(transition.to.z);
        for (let by = minY; by <= maxY; by += 1) {
          recordSection(bx, by, bz);
        }
      }
      return { prefix: candidate, sections };
    };
    const unsubscribeRetryPrefix = runtime.map.subscribeChanges((report) => {
      if (bestRetryPrefix === null) return;
      for (const section of report.sections) {
        if (!section.invalidated) continue;
        const key = `${section.key.dim}|${section.key.cx},${section.key.cz},${section.key.sy}`;
        if (bestRetryPrefix.sections.has(key)) {
          bestRetryPrefix = null;
          return;
        }
      }
    });
    try {
      result = await run(primary, snapped);
      bestRetryPrefix = nextRetryPrefix(bestRetryPrefix, result, lastValidPrefix);
      while (!uniqueBudgetExhausted && !concurrentInvalidated && canContinue() &&
        result.status !== "FOUND" && result.unavailableSections.length > 0 &&
        (maxSurfaceReads === undefined || uniqueCells.size < maxSurfaceReads) &&
        await prepare(result.unavailableSections) && canContinue()
      ) {
        snapped = snapTarget(primaryStart);
        result = await run(primary, snapped);
        bestRetryPrefix = nextRetryPrefix(bestRetryPrefix, result, lastValidPrefix);
      }
      if ((calibration !== undefined || (arrival.kind === "near" && snapped !== undefined)) &&
        (result.status === "NO_PATH_IN_MEMORY" || result.status === "UNSUPPORTED" ||
          (calibration !== undefined && (rawFirst || calibration.kind === "drop") &&
            (result.status === "INSUFFICIENT_EVIDENCE" || result.status === "BUDGET_EXHAUSTED"))) &&
        !(rawFirst && corridor !== undefined && request.goalMetric === "horizontal" &&
          (result.prefix?.transitions.length ?? 0) > 0) &&
        !uniqueBudgetExhausted && !concurrentInvalidated && canContinue() &&
        (maxSurfaceReads === undefined || uniqueCells.size < maxSurfaceReads)
      ) {
        const maxNodes = (budget.maxNodes ?? DEFAULT_LAND_SEARCH_MAX_NODES) - result.stats.nodesReached;
        const maxEdges = (budget.maxEdges ?? DEFAULT_LAND_SEARCH_MAX_EDGES) - result.stats.edgesEvaluated;
        const maxSearchMs = (budget.maxSearchMs ?? 1500) - result.stats.durationMs;
        if (maxNodes > 0 && maxEdges > 0 && maxSearchMs > 0) {
          const spent = result.stats;
          const alternateTarget = calibration === undefined ? undefined : snapTarget(alternative?.to ?? bodyFeet);
          const fallback = await run(alternative, alternateTarget, { maxNodes, maxEdges, maxSearchMs });
          bestRetryPrefix = nextRetryPrefix(bestRetryPrefix, fallback, lastValidPrefix);
          const hasUsablePrefix = (candidate: typeof result): boolean =>
            candidate.prefix !== undefined && !candidate.prefix.atStart && candidate.prefix.transitions.length > 0;
          const primaryHasPrefix = hasUsablePrefix(result);
          const fallbackHasPrefix = hasUsablePrefix(fallback);
          // Preserve a stronger calibrated prefix instead of discarding it when
          // the uncalibrated fallback hits a narrow stair wall or ceiling earlier.
          const keepPrimary =
            fallback.status !== "FOUND" &&
            primaryHasPrefix &&
            (!fallbackHasPrefix ||
              result.prefix!.distanceToTarget < fallback.prefix!.distanceToTarget - GATE_EPS);
          const winner = keepPrimary ? result : fallback;
          result = {
            ...winner,
            stats: {
              ...winner.stats,
              nodesReached: spent.nodesReached + fallback.stats.nodesReached,
              nodesExpanded: spent.nodesExpanded + fallback.stats.nodesExpanded,
              edgesEvaluated: spent.edgesEvaluated + fallback.stats.edgesEvaluated,
              sectionsRead: spent.sectionsRead + fallback.stats.sectionsRead,
              staleReads: spent.staleReads + fallback.stats.staleReads,
              corridorSkipped: spent.corridorSkipped + fallback.stats.corridorSkipped,
              durationMs: spent.durationMs + fallback.stats.durationMs,
              yieldCount: spent.yieldCount + fallback.stats.yieldCount,
              maxSyncSliceMs: Math.max(spent.maxSyncSliceMs, fallback.stats.maxSyncSliceMs),
            },
          };
        }
      }
      if (
        !concurrentInvalidated &&
        !request.signal?.aborted &&
        bestRetryPrefix !== null &&
        [...bestRetryPrefix.sections.values()].every(
          (entry) =>
            runtime.map.residencyGeneration(entry.dim, entry.cx, entry.cz, entry.sy) ===
            entry.generation
        )
      ) {
        preservedRetryPrefix = bestRetryPrefix.prefix;
      }
    } finally {
      unsubscribeRetryPrefix();
    }
  } finally {
    if (allLeaseTokens.length > 0) {
      releaseLeases(runtime, allLeaseTokens);
    }
  }

  // Current candidates stop at the first unverified footprint. Remembered
  // candidates describe historical geometry; execution verifies each live edge.
  let gatedStatus = concurrentInvalidated
    ? "INVALIDATED"
    : uniqueBudgetExhausted
      ? "BUDGET_EXHAUSTED"
      : result.status;
  let gatedReason = concurrentInvalidated
    ? "search dependency changed during search"
    : uniqueBudgetExhausted
      ? "surface read budget exhausted"
      : result.reason;
  let gatedBudget = concurrentInvalidated
    ? null
    : uniqueBudgetExhausted
      ? "reads"
      : (result.budget ?? null);
  let gatedTransitions =
    concurrentInvalidated || uniqueBudgetExhausted ? [] : result.transitions;
  let gatedPoints =
    concurrentInvalidated || uniqueBudgetExhausted
      ? [result.from]
      : result.points;
  const currentPrefix =
    result.prefix ??
    (gatedStatus === "BUDGET_EXHAUSTED" ? lastValidPrefix : undefined);
  let gatedPrefix = concurrentInvalidated
    ? undefined
    : (gatedStatus === "BUDGET_EXHAUSTED" || gatedStatus === "INSUFFICIENT_EVIDENCE") &&
        preservedRetryPrefix !== undefined &&
        (currentPrefix === undefined ||
          currentPrefix.atStart ||
          currentPrefix.transitions.length === 0 ||
          preservedRetryPrefix.distanceToTarget < currentPrefix.distanceToTarget - GATE_EPS)
      ? preservedRetryPrefix
      : currentPrefix;
  const gatedBoundaries: RawRouteBoundary[] = [...result.boundaries];
  if (movementBoundary !== undefined && gatedStatus === "UNSUPPORTED") {
    gatedBoundaries.unshift(movementBoundary);
  }
  // Edge policy rejections limit the search without implying unsupported
  // movement. Preserve genuine unsupported boundaries when reported.
  // Even when dense cave walls truncate `boundaries`, the backend emits its
  // policy-exclusion reason before checking `counts.UNSUPPORTED`, so treat a
  // policy-exclusion result with no reported UNSUPPORTED boundary as
  // NO_PATH_IN_MEMORY rather than misclassifying the route as unsupported.
  if (
    edgePolicy !== undefined &&
    gatedStatus === "UNSUPPORTED" &&
    (result.policy?.rejectedEdges ?? 0) > 0 &&
    !gatedBoundaries.some((entry) => entry.status === "UNSUPPORTED") &&
    (!result.stats.boundariesTruncated ||
      result.reason.startsWith("the caller edge policy excluded"))
  ) {
    gatedStatus = "NO_PATH_IN_MEMORY";
    gatedReason =
      "no candidate was found within the available geometry, requested movement kinds and requested corridor";
  }
  const effectiveDescentRejected = gatedStatus !== "FOUND" && (descentRejected || anyDescentRejected);
  const effectiveAscentRejected = gatedStatus !== "FOUND" && (ascentRejected || anyAscentRejected);
  if (gatedStatus === "NO_PATH_IN_MEMORY") {
    if (effectiveDescentRejected) gatedReason = "descent_limit";
    else if (effectiveAscentRejected) gatedReason = "ascent_limit";
  }
  const prefixEndpoint = gatedPrefix?.endpoint;
  const boundaryAnchor = prefixEndpoint ?? bodyFeet;
  const boundaryDistanceToAnchor = (point: MinecraftRouteVec3): number =>
    Math.hypot(
      point.x - boundaryAnchor.x,
      point.y - boundaryAnchor.y,
      point.z - boundaryAnchor.z
    );
  const shouldPromoteBoundary = (candidateFrom: MinecraftRouteVec3): boolean => {
    const candidateDistance = boundaryDistanceToAnchor(candidateFrom);
    if (candidateDistance <= 6) return true;
    let nearestBlocked = Infinity;
    for (const entry of gatedBoundaries) {
      if (entry.status !== "BLOCKED") continue;
      const dist = boundaryDistanceToAnchor(entry.from);
      if (dist < nearestBlocked) nearestBlocked = dist;
    }
    return candidateDistance <= nearestBlocked + 2;
  };
  const rejectedFluid = (prefixEndpoint === undefined
    ? undefined
    : fluidRejections.get(supportRejectionKey(prefixEndpoint))) ?? firstFluidRejection ?? null;
  let fluidPromoted = false;
  if (
    gatedStatus !== "FOUND" &&
    gatedStatus !== "CANCELLED" &&
    gatedStatus !== "INVALIDATED" &&
    !effectiveDescentRejected &&
    !effectiveAscentRejected &&
    rejectedFluid !== null
  ) {
    const cell = rejectedFluid.cell;
    const detail =
      rejectedFluid.kind === "lava"
        ? `route enters lava hazard at (${cell.x},${cell.y},${cell.z})`
        : rejectedFluid.kind === "hazard"
          ? `route enters ${rejectedFluid.block} hazard at (${cell.x},${cell.y},${cell.z})`
          : `route enters water at (${cell.x},${cell.y},${cell.z}) (needs dry footing — move.swim, boat: item.use + vehicle.mount + vehicle.drive, or bridging)`;
    const promoteFluid = shouldPromoteBoundary(rejectedFluid.from);
    const fluidBoundary: RawRouteBoundary = {
      from: rejectedFluid.from,
      to: rejectedFluid.to,
      status: "BLOCKED",
      reason: detail,
      evidenceCells: [cell],
    };
    if (promoteFluid) {
      fluidPromoted = true;
      if (gatedStatus === "NO_PATH_IN_MEMORY") {
        gatedReason = detail;
      }
      gatedBoundaries.unshift(fluidBoundary);
    } else {
      gatedBoundaries.push(fluidBoundary);
    }
    if (
      gatedPrefix !== undefined &&
      Math.hypot(
        gatedPrefix.endpoint.x - rejectedFluid.from.x,
        gatedPrefix.endpoint.y - rejectedFluid.from.y,
        gatedPrefix.endpoint.z - rejectedFluid.from.z
      ) < 0.05
    ) {
      gatedPrefix = { ...gatedPrefix, knownBlockerAhead: fluidBoundary };
    }
  }
  const rejectedAutoStepCeiling = autoStepCeilingRejection.first;
  if (
    gatedStatus !== "FOUND" &&
    gatedStatus !== "CANCELLED" &&
    gatedStatus !== "INVALIDATED" &&
    !descentRejected &&
    !ascentRejected &&
    !fluidPromoted &&
    rejectedAutoStepCeiling !== null
  ) {
    const cell = rejectedAutoStepCeiling.cell;
    const detail = `collision with ${rejectedAutoStepCeiling.block} at (${cell.x}, ${cell.y}, ${cell.z}) during auto-step ceiling clearance`;
    if (gatedStatus === "NO_PATH_IN_MEMORY") {
      gatedReason = detail;
    }
    const ceilingBoundary: RawRouteBoundary = {
      from: rejectedAutoStepCeiling.from,
      to: rejectedAutoStepCeiling.to,
      status: "BLOCKED",
      reason: detail,
      evidenceCells: [cell],
    };
    gatedBoundaries.unshift(ceilingBoundary);
    if (
      gatedPrefix !== undefined &&
      Math.hypot(
        gatedPrefix.endpoint.x - rejectedAutoStepCeiling.from.x,
        gatedPrefix.endpoint.y - rejectedAutoStepCeiling.from.y,
        gatedPrefix.endpoint.z - rejectedAutoStepCeiling.from.z
      ) < 0.05
    ) {
      gatedPrefix = { ...gatedPrefix, knownBlockerAhead: ceilingBoundary };
    }
  }
  const prefixSupportRejection = prefixEndpoint === undefined
    ? undefined
    : destinationSupportRejections.get(supportRejectionKey(prefixEndpoint));
  const rejectedDestinationSupport = prefixSupportRejection ?? firstDestinationSupportRejection;
  if (
    gatedStatus !== "FOUND" &&
    gatedStatus !== "CANCELLED" &&
    gatedStatus !== "INVALIDATED" &&
    !descentRejected &&
    !ascentRejected &&
    rejectedAutoStepCeiling === null &&
    rejectedDestinationSupport !== undefined
  ) {
    const { from, to, cell } = rejectedDestinationSupport;
    const detail = missingDestinationSupportDetail(cell);
    const promoteSupport = shouldPromoteBoundary(from);
    if (promoteSupport && gatedStatus === "NO_PATH_IN_MEMORY" && !fluidPromoted) {
      gatedReason = detail;
    }
    if (!gatedBoundaries.some(entry => entry.status === "BLOCKED" && sameFlooredEdge(entry, rejectedDestinationSupport))) {
      const boundary: RawRouteBoundary = {
        from,
        to,
        status: "BLOCKED",
        reason: detail,
        evidenceCells: [cell],
      };
      if (promoteSupport) {
        gatedBoundaries.unshift(boundary);
      } else {
        gatedBoundaries.push(boundary);
      }
      if (
        gatedPrefix !== undefined &&
        gatedPrefix.knownBlockerAhead === undefined &&
        Math.hypot(gatedPrefix.endpoint.x - from.x, gatedPrefix.endpoint.y - from.y, gatedPrefix.endpoint.z - from.z) < 0.05
      ) {
        gatedPrefix = { ...gatedPrefix, knownBlockerAhead: boundary };
      }
    }
  }
  // An adjacent portal block (e.g. standing right next to a Nether portal while
  // exploring away from it) produces an UNSUPPORTED boundary by design so A*
  // never walks into it. When the requested target is outside any portal and
  // real BLOCKED geometry/hazards prevented finding a path, surface
  // NO_PATH_IN_MEMORY rather than hijacking the result into unsupported_route.
  if (
    gatedStatus === "UNSUPPORTED" &&
    movementBoundary === undefined &&
    !result.stats.boundariesTruncated &&
    gatedBoundaries.some((entry) => entry.status === "BLOCKED") &&
    gatedBoundaries.some(isPortalUnsupportedBoundary) &&
    gatedBoundaries.every(
      (entry) =>
        entry.status !== "UNSUPPORTED" || isPortalUnsupportedBoundary(entry)
    ) &&
    !targetOverlapsPortal(
      target,
      bodyHalfWidth,
      body.height,
      policyNeighborRead
    )
  ) {
    gatedStatus = "NO_PATH_IN_MEMORY";
    if (descentRejected) gatedReason = "descent_limit";
    else if (ascentRejected) gatedReason = "ascent_limit";
    else {
      const blocked = gatedBoundaries.find((entry) => entry.status === "BLOCKED");
      gatedReason =
        blocked?.reason ??
        "no candidate was found within the available geometry, requested movement kinds and requested corridor";
    }
  }
  const wasBudgetExhausted = gatedStatus === "BUDGET_EXHAUSTED";
  const candidateSequence =
    gatedStatus === "FOUND"
      ? gatedTransitions
      : gatedStatus !== "CANCELLED" &&
          gatedStatus !== "INVALIDATED"
        ? (gatedPrefix?.transitions ?? [])
        : [];
  const readGateCell = cachedCellReader(runtime.map, dim, bodyFeet);
  for (let index = 0; currentEvidence && index < candidateSequence.length; index += 1) {
    const step = candidateSequence[index]!;
    const sweepFrom = index === 0 ? bodyFeet : candidateSequence[index - 1]!.to;
    const gate = evidenceGate(
      runtime,
      dim,
      step.kind,
      sweepFrom,
      step.to,
      now,
      body.width,
      body.height,
      index === 0 ? stanceRules.shapeProvider : request.rules.shapeProvider,
      readGateCell
    );
    if (gate === null) continue;
    if (!wasBudgetExhausted) {
      gatedStatus = "INSUFFICIENT_EVIDENCE";
      gatedReason = `route evidence is not current: ${gate.reasons[0]?.detail ?? gate.status}`;
    }
    gatedTransitions = [];
    gatedPoints = [result.from];
    if (index === 0) {
      gatedPrefix = undefined;
    } else {
      const valid = candidateSequence.slice(0, index);
      const endpoint = valid[valid.length - 1]!.to;
      const distanceToTarget = routeTargetDistance(endpoint, target, arrival, searchRequest.goalMetric);
      gatedPrefix = {
        endpoint,
        points: [result.from, ...valid.map((entry) => entry.to)],
        transitions: valid,
        distanceToTarget,
        atTarget: false,
        atStart: false,
      };
    }
    if (wasBudgetExhausted) {
      break;
    }
    const evidenceCells = gate.reasons.flatMap((entry) => entry.cells);
    const existingIndex = gatedBoundaries.findIndex(
      (entry) => sameFlooredEdge(entry, step) && entry.status === gate.status
    );
    const existing =
      existingIndex === -1 ? undefined : gatedBoundaries.splice(existingIndex, 1)[0];
    const gateBoundary: RawRouteBoundary = {
      from: step.from,
      to: step.to,
      status: gate.status,
      reason: gatedReason,
      ...(existing?.supportColumn === undefined
        ? {}
        : { supportColumn: existing.supportColumn }),
      ...(evidenceCells.length === 0 ? {} : { evidenceCells }),
    };
    // Prepend the gating boundary so boundary selection always sees its
    // exact evidenceCells ahead of lower-priority search boundaries.
    gatedBoundaries.unshift(gateBoundary);
    break;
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
    if (gatedPrefix?.atStart || gatedPrefix?.transitions.length === 0) {
      gatedPrefix = undefined;
    }
  }

  const unavailable = result.unavailableSections.map((section) =>
    Object.freeze({
      dim: section.dim,
      cx: section.cx,
      cz: section.cz,
      sy: section.sy,
    })
  );

  // Enrich UNKNOWN/STALE/INCOMPLETE boundaries that lack explicit evidenceCells
  // using the same positive-overlap body AABB gate so fractional-feet overhang
  // corners (which sit outside floor(to)'s immediate 4-neighbourhood) are
  // surfaced to boundary observation.
  const MAX_ENRICHED_BOUNDARIES = 16;
  let enrichedBoundaries = 0;
  const supportRead = neighborRead(runtime, preflightCell, !currentEvidence);
  const missingSupportCells = (feet: MinecraftRouteVec3) => {
    const absent: MinecraftRouteVec3[] = [];
    for (const cell of supportCells(feet, halfWidth)) {
      const observed = supportRead.cell(cell.x, cell.y, cell.z);
      if (observed.kind !== "observed") return undefined;
      const resolved = stanceRules.shapeProvider.resolve(observed.state, observed.pos, supportRead);
      if (resolved.kind !== "shape") return undefined;
      if (resolved.shape.supportFaces.some(face => Math.abs(cell.y + face.top - feet.y) <= GATE_EPS &&
        overlapsFootprint(feet, halfWidth, cell, face))) return [];
      absent.push(cell);
    }
    return absent;
  };
  const readsBeforeDiagnostics = uniqueCells.size;
  for (let i = 0; i < gatedBoundaries.length; i += 1) {
    const entry = gatedBoundaries[i]!;
    if (entry.status !== "BLOCKED") continue;
    const attributed = attributeProtrudingCollision(
      entry.reason,
      entry.evidenceCells,
      supportRead,
      request.rules.shapeProvider
    );
    if (attributed === null) continue;
    gatedBoundaries[i] = {
      ...entry,
      reason: attributed.detail,
      ...(attributed.cells === undefined ? {} : { evidenceCells: attributed.cells }),
    };
  }
  if (gatedPrefix?.knownBlockerAhead?.status === "BLOCKED") {
    const blocker = gatedPrefix.knownBlockerAhead;
    const blockerCells = "evidenceCells" in blocker ? blocker.evidenceCells : undefined;
    const attributed = attributeProtrudingCollision(
      blocker.reason,
      blockerCells,
      supportRead,
      request.rules.shapeProvider
    );
    if (attributed !== null) {
      gatedPrefix = {
        ...gatedPrefix,
        knownBlockerAhead: {
          ...blocker,
          reason: attributed.detail,
          ...(attributed.cells === undefined ? {} : { evidenceCells: attributed.cells }),
        },
      };
    }
  }
  for (
    let i = 0;
    currentEvidence && i < gatedBoundaries.length && enrichedBoundaries < MAX_ENRICHED_BOUNDARIES;
    i += 1
  ) {
    const entry = gatedBoundaries[i]!;
    // The backend search retains the reason but drops the transition evidence cells.
    if (entry.status === "BLOCKED" && boundedBody && canStartPreflight() &&
        entry.reason === "no observed standable face at the exact required feet height" &&
        entry.evidenceCells === undefined) {
      enrichedBoundaries += 1;
      const source = missingSupportCells(entry.from);
      const destination = missingSupportCells(entry.to);
      if (source !== undefined && destination !== undefined && source.length + destination.length > 0) {
        const enriched = { ...entry, evidenceCells: [...source, ...destination] };
        gatedBoundaries[i] = enriched;
        const blocker = gatedPrefix?.knownBlockerAhead;
        if (gatedPrefix !== undefined && blocker?.reason === entry.reason &&
            blocker.from.x === entry.from.x && blocker.from.y === entry.from.y && blocker.from.z === entry.from.z &&
            blocker.to.x === entry.to.x && blocker.to.y === entry.to.y && blocker.to.z === entry.to.z) {
          gatedPrefix = { ...gatedPrefix, knownBlockerAhead: enriched };
        }
      }
      continue;
    }
    if (
      (entry.status !== "UNKNOWN" &&
        entry.status !== "STALE" &&
        entry.status !== "INCOMPLETE") ||
      (entry.evidenceCells !== undefined && entry.evidenceCells.length > 0)
    ) {
      continue;
    }
    const dy = entry.to.y - entry.from.y;
    const horiz = Math.hypot(entry.to.x - entry.from.x, entry.to.z - entry.from.z);
    const kind: MinecraftRouteMovementKind =
      dy > 0.15
        ? "step"
        : dy < -0.15
          ? "drop"
          : horiz > 1.5
            ? "jump"
            : "walk";
    const gate = evidenceGate(
      runtime,
      dim,
      kind,
      entry.from,
      entry.to,
      now,
      body.width,
      body.height,
      request.rules.shapeProvider,
      readGateCell
    );
    enrichedBoundaries += 1;
    if (gate === null) continue;
    const cells = gate.reasons.flatMap((reason) => reason.cells);
    if (cells.length === 0) continue;
    gatedBoundaries[i] = {
      ...entry,
      ...(entry.status === "UNKNOWN" &&
      (gate.status === "STALE" || gate.status === "INCOMPLETE")
        ? { status: gate.status }
        : {}),
      evidenceCells: cells,
    };
  }

  preflightSurfaceReads += uniqueCells.size - readsBeforeDiagnostics;
  const totalSurfaceReads = uniqueBudgetExhausted
    ? (maxSurfaceReads ?? uniqueCells.size)
    : Math.min(preflightSurfaceReads + totalRawSurfaceReads, uniqueCells.size);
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
    transitions: Object.freeze(gatedTransitions.map(transition => mapTransition(transition, normalizeMicro))),
    cost: gatedStatus === "FOUND" && normalizeMicro
      ? gatedTransitions.reduce((cost, transition) => cost + (isMicroElevation(transition) ? 1 : transition.cost), 0)
      : result.cost,
    boundaries: Object.freeze(gatedBoundaries.map(mapBoundary)),
    prefix:
      gatedPrefix === undefined ? null : mapPrefix(gatedPrefix, normalizeMicro),
    corridorLimited: result.corridorLimited === true || alongRejected,
    unavailableSections: Object.freeze(unavailable),
    reason: gatedReason,
    budget: gatedBudget,
    evaluatedAt: result.evaluatedAt,
    stats: mapStats({
      ...result.stats,
      surfaceReads: totalSurfaceReads,
    }),
    preparation,
    searches,
    deepestReachable:
      concurrentInvalidated || deepestReachable === null
        ? null
        : frozenPoint(deepestReachable),
    ...(!concurrentInvalidated && (effectiveDescentRejected || effectiveAscentRejected)
      ? {
          elevationRejected: Object.freeze({
            descent: effectiveDescentRejected,
            ascent: effectiveAscentRejected,
          }),
        }
      : {}),
  });
}

const HANGING_VINE_BLOCKS: ReadonlySet<string> = new Set([
  "vine",
  "cave_vines",
  "cave_vines_plant",
  "twisting_vines",
  "twisting_vines_plant",
  "weeping_vines",
  "weeping_vines_plant",
]);
const EMPTY_VINE_CLIMB_REGIONS = Object.freeze({
  kind: "regions" as const,
  regions: Object.freeze([]),
});

/**
 * Prevents floor-resting hanging vines (e.g., 1-block vine stubs or lush-cave
 * cave_vines touching solid ground) from triggering `land-search`'s climb-only
 * expansion branch, which otherwise suppresses ordinary `walk`/`step`/`drop`
 * exits and forces 60-step detours or false `NO_PATH`. Real ladders, scaffolding,
 * suspended mid-air vines, and continuous multi-block wall vines stay climbable.
 */
function rulesWithGroundedVinePassthrough(
  rules: MinecraftRouteSearchRequest["rules"],
  readCell: (x: number, y: number, z: number) => SpatialCellView,
  readNeighbor: NeighborRead
): MinecraftRouteSearchRequest["rules"] {
  const baseClimb = rules.climbProvider;
  if (baseClimb === undefined) return rules;
  return Object.freeze({
    ...rules,
    climbProvider: Object.freeze({
      version: baseClimb.version,
      resolve(
        input: Parameters<typeof baseClimb.resolve>[0],
        read: Parameters<typeof baseClimb.resolve>[1]
      ) {
        const resolved = baseClimb.resolve(input, read);
        if (resolved.kind !== "regions" || resolved.regions.length === 0) return resolved;
        const name = stripMinecraftPrefix(input.state.name);
        if (!HANGING_VINE_BLOCKS.has(name)) return resolved;
        const below = readCell(input.cell.x, input.cell.y - 1, input.cell.z);
        if (!below.observed) return resolved;
        const belowResolved = rules.shapeProvider.resolve(
          below.evidence.observation.state,
          { x: input.cell.x, y: input.cell.y - 1, z: input.cell.z },
          readNeighbor
        );
        if (belowResolved.kind !== "shape") return resolved;
        const hasFullSolidFloor = belowResolved.shape.supportFaces.some(
          (face) =>
            face.top === 1 &&
            face.minX <= 0 &&
            face.maxX >= 1 &&
            face.minZ <= 0 &&
            face.maxZ >= 1
        );
        if (!hasFullSolidFloor) return resolved;
        if (
          name === "vine" ||
          name === "twisting_vines" ||
          name === "twisting_vines_plant"
        ) {
          const above = readCell(input.cell.x, input.cell.y + 1, input.cell.z);
          if (
            above.observed &&
            CLIMBABLE_BLOCK_NAMES.has(stripMinecraftPrefix(above.evidence.observation.state.name))
          ) {
            return resolved;
          }
        }
        return EMPTY_VINE_CLIMB_REGIONS;
      },
    }),
  });
}

interface EvidenceGateFailure {
  readonly status: "STALE" | "UNKNOWN" | "INCOMPLETE";
  readonly reasons: readonly MinecraftRouteTransitionReason[];
}

/** Positive-overlap boundary tolerance matching `@ludensagent/minecraft-3d-memory`. */
const GATE_EPS = 1e-9;
const MIN_LATERAL_OVERHANG_SUPPORT = 0.2;
/** Standing jump apex matching `@ludensagent/minecraft-3d-memory`'s land transition envelope. */
const GATE_JUMP_APEX = 1.25;

interface GateAabb {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
}

function gateBodyAabb(
  feet: MinecraftRouteVec3,
  halfWidth: number,
  bodyHeight: number
): GateAabb {
  return {
    minX: feet.x - halfWidth,
    maxX: feet.x + halfWidth,
    minY: feet.y,
    maxY: feet.y + bodyHeight,
    minZ: feet.z - halfWidth,
    maxZ: feet.z + halfWidth,
  };
}

function hazardIntersectsBody(
  pos: MinecraftRouteVec3,
  feet: MinecraftRouteVec3,
  halfWidth: number,
  bodyHeight: number
): boolean {
  const bounds = gateBodyAabb(feet, halfWidth, bodyHeight);
  return (
    pos.x >= Math.floor(bounds.minX + GATE_EPS) &&
    pos.x <= Math.floor(bounds.maxX - GATE_EPS) &&
    pos.y >= Math.floor(bounds.minY + GATE_EPS) &&
    pos.y <= Math.floor(bounds.maxY - GATE_EPS) &&
    pos.z >= Math.floor(bounds.minZ + GATE_EPS) &&
    pos.z <= Math.floor(bounds.maxZ - GATE_EPS)
  );
}

const LAND_HAZARD_BLOCKS: ReadonlySet<string> = new Set([
  "fire",
  "soul_fire",
  "magma_block",
  "campfire",
  "soul_campfire",
  "cactus",
  "powder_snow",
]);

type LandHazardMatch = {
  readonly kind: "lava" | "water" | "hazard";
  readonly block: string;
  readonly cell: MinecraftRouteVec3;
};

const HAZARD_LAVA = Object.freeze({ kind: "lava" as const, block: "lava" });
const HAZARD_WATER = Object.freeze({ kind: "water" as const, block: "water" });
const HAZARD_BY_BLOCK = new Map<string, { readonly kind: "hazard"; readonly block: string }>(
  [...LAND_HAZARD_BLOCKS].map((block) => [block, Object.freeze({ kind: "hazard" as const, block })])
);

function stripMinecraftPrefix(name: string): string {
  return name.charCodeAt(0) === 109 && name.startsWith("minecraft:") ? name.slice(10) : name;
}

function cellLandHazard(
  view: SpatialCellView
): { readonly kind: "lava" | "water" | "hazard"; readonly block: string } | null {
  if (!view.observed) return null;
  const state = view.evidence.observation.state;
  const name = stripMinecraftPrefix(state.name);
  if (name === "lava" || name === "flowing_lava") return HAZARD_LAVA;
  const blockHazard = HAZARD_BY_BLOCK.get(name);
  if (blockHazard !== undefined) return blockHazard;
  return WATER_BLOCKS.has(name) || name === "flowing_water" || state.properties.waterlogged === "true"
    ? HAZARD_WATER
    : null;
}

function dropOvershootHazardExtraCost(
  from: MinecraftRouteVec3,
  to: MinecraftRouteVec3,
  readCell: (x: number, y: number, z: number) => SpatialCellView
): number {
  const stepX = Math.sign(Math.floor(to.x) - Math.floor(from.x));
  const stepZ = Math.sign(Math.floor(to.z) - Math.floor(from.z));
  if (stepX === 0 && stepZ === 0) return 0;

  const x = Math.floor(to.x) + stepX;
  const z = Math.floor(to.z) + stepZ;
  const startY = Math.floor(to.y - GATE_EPS);
  let unobstructedLayers = 0;
  let confirmedRunout = true;
  for (let y = startY; y >= startY - 8; y -= 1) {
    const cell = readCell(x, y, z);
    if (!cell.observed) {
      // An unknown layer breaks cliff evidence, but observed lava below it still matters.
      confirmedRunout = false;
      continue;
    }
    const hazard = cellLandHazard(cell);
    if (hazard?.kind === "lava") return 24;
    const name = stripMinecraftPrefix(cell.evidence.observation.state.name);
    if (hazard === null && name !== "air" && name !== "cave_air" && name !== "void_air") break;
    if (confirmedRunout) unobstructedLayers += 1;
  }
  return unobstructedLayers >= 3 ? 8 : 0;
}

function bodyHazardAt(
  feet: MinecraftRouteVec3,
  halfWidth: number,
  bodyHeight: number,
  readCell: (x: number, y: number, z: number) => SpatialCellView,
  checkSupport: boolean
): LandHazardMatch | null {
  const bounds = gateBodyAabb(feet, halfWidth, bodyHeight);
  const minX = Math.floor(bounds.minX + GATE_EPS);
  const maxX = Math.floor(bounds.maxX - GATE_EPS);
  const minY = Math.floor(bounds.minY + GATE_EPS);
  const maxY = Math.floor(bounds.maxY - GATE_EPS);
  const minZ = Math.floor(bounds.minZ + GATE_EPS);
  const maxZ = Math.floor(bounds.maxZ - GATE_EPS);
  let blockHazard: LandHazardMatch | null = null;
  let waterCell: MinecraftRouteVec3 | null = null;
  for (let x = minX; x <= maxX; x += 1) {
    for (let z = minZ; z <= maxZ; z += 1) {
      for (let y = minY; y <= maxY; y += 1) {
        const hit = cellLandHazard(readCell(x, y, z));
        if (hit === null) continue;
        if (hit.kind === "lava") return { kind: "lava", block: "lava", cell: { x, y, z } };
        if (hit.kind === "hazard") blockHazard ??= { kind: "hazard", block: hit.block, cell: { x, y, z } };
        else waterCell ??= { x, y, z };
      }
    }
  }
  if (checkSupport) {
    const floorY = Math.floor(feet.y - GATE_EPS);
    if (floorY < minY) {
      for (let x = minX; x <= maxX; x += 1) {
        for (let z = minZ; z <= maxZ; z += 1) {
          const hit = cellLandHazard(readCell(x, floorY, z));
          if (hit?.kind === "hazard") {
            blockHazard ??= { kind: "hazard", block: hit.block, cell: { x, y: floorY, z } };
          }
        }
      }
    }
  }
  if (blockHazard !== null) return blockHazard;
  return waterCell === null ? null : { kind: "water", block: "water", cell: waterCell };
}

const BURN_CACHE_XZ_OFFSET = 16_384;
const BURN_CACHE_XZ_SPAN = 32_768;
const BURN_CACHE_Y_OFFSET = 2_048;
const BURN_CACHE_Y_SPAN = 4_096;

/**
 * Adds a soft buffer around observed burn and contact hazards, memoized per
 * exact destination body-cell footprint within a single search run.
 */
function createAdjacentBurnHazardCostReader(
  halfWidth: number,
  bodyHeight: number,
  readCell: (x: number, y: number, z: number) => SpatialCellView,
  origin: MinecraftRouteVec3
): (to: MinecraftRouteVec3) => number {
  const baseX = Math.floor(origin.x);
  const baseY = Math.floor(origin.y);
  const baseZ = Math.floor(origin.z);
  const intCache = new Map<number, number>();
  const strCache = new Map<string, number>();

  const compute = (
    bodyMinX: number,
    bodyMaxX: number,
    bodyMinZ: number,
    bodyMaxZ: number,
    floorY: number,
    minY: number,
    maxY: number
  ): number => {
    let extraCost = 0;
    const bodyNonEmptyY = minY <= maxY;
    for (let x = bodyMinX - 1; x <= bodyMaxX + 1; x += 1) {
      const xInBody = x >= bodyMinX && x <= bodyMaxX;
      for (let z = bodyMinZ - 1; z <= bodyMaxZ + 1; z += 1) {
        const overlapsBodyFootprint =
          bodyNonEmptyY && xInBody && z >= bodyMinZ && z <= bodyMaxZ;
        for (let y = floorY; y <= maxY; y += 1) {
          if (overlapsBodyFootprint && y >= minY) continue;
          const hit = cellLandHazard(readCell(x, y, z));
          if (hit === null) continue;
          if (hit.kind === "lava") return 6;
          if (y >= minY && (hit.block === "fire" || hit.block === "soul_fire" || hit.block === "cactus")) {
            extraCost = 4;
          }
        }
      }
    }
    return extraCost;
  };

  return (to) => {
    const bodyMinX = Math.floor(to.x - halfWidth + GATE_EPS);
    const bodyMaxX = Math.floor(to.x + halfWidth - GATE_EPS);
    const bodyMinZ = Math.floor(to.z - halfWidth + GATE_EPS);
    const bodyMaxZ = Math.floor(to.z + halfWidth - GATE_EPS);
    const floorY = Math.floor(to.y - GATE_EPS);
    const minY = Math.floor(to.y + GATE_EPS);
    const maxY = Math.floor(to.y + bodyHeight - GATE_EPS);
    const dxSpan = bodyMaxX - bodyMinX;
    const dzSpan = bodyMaxZ - bodyMinZ;
    const dMinY = minY - floorY;
    const dMaxY = maxY - minY;
    const rx = bodyMinX - baseX + BURN_CACHE_XZ_OFFSET;
    const rz = bodyMinZ - baseZ + BURN_CACHE_XZ_OFFSET;
    const ry = floorY - baseY + BURN_CACHE_Y_OFFSET;
    if (
      rx >= 0 && rx < BURN_CACHE_XZ_SPAN &&
      rz >= 0 && rz < BURN_CACHE_XZ_SPAN &&
      ry >= 0 && ry < BURN_CACHE_Y_SPAN &&
      dxSpan >= 0 && dxSpan <= 1 &&
      dzSpan >= 0 && dzSpan <= 1 &&
      dMinY >= 0 && dMinY <= 1 &&
      dMaxY >= 0 && dMaxY <= 3
    ) {
      const flags = (dxSpan << 4) | (dzSpan << 3) | (dMinY << 2) | dMaxY;
      const packed = ((rx * BURN_CACHE_XZ_SPAN + rz) * BURN_CACHE_Y_SPAN + ry) * 32 + flags;
      const hit = intCache.get(packed);
      if (hit !== undefined) return hit;
      const cost = compute(bodyMinX, bodyMaxX, bodyMinZ, bodyMaxZ, floorY, minY, maxY);
      intCache.set(packed, cost);
      return cost;
    }
    const key = `${bodyMinX},${bodyMaxX},${bodyMinZ},${bodyMaxZ},${floorY},${minY},${maxY}`;
    const hit = strCache.get(key);
    if (hit !== undefined) return hit;
    const cost = compute(bodyMinX, bodyMaxX, bodyMinZ, bodyMaxZ, floorY, minY, maxY);
    strCache.set(key, cost);
    return cost;
  };
}

/**
 * Land navigation cannot safely traverse lava, fire/magma/contact hazards, or
 * enter standing water (where walk_waypoints refuses or step-ups fail). Allows
 * dry bridges above water, jumps over recessed below-feet hazard trenches,
 * and departures from a hazard onto dry land. Jumps through body-height
 * lava, fire, or contact hazards are blocked.
 */
function disallowedFluidHazard(
  from: MinecraftRouteVec3 | undefined,
  to: MinecraftRouteVec3,
  hazards: readonly { readonly kind: string; readonly pos: MinecraftRouteVec3 }[] | undefined,
  halfWidth: number,
  bodyHeight: number,
  readCell?: (x: number, y: number, z: number) => SpatialCellView,
  edgeKind?: MinecraftRouteMovementKind
): LandHazardMatch | null {
  let blockHazard: LandHazardMatch | null = null;
  let waterCell: MinecraftRouteVec3 | null = null;
  const steppingUp = from !== undefined && to.y > from.y + 0.15;
  if (hazards !== undefined) {
    for (const hazard of hazards) {
      if (hazard.kind === "lava_contact") {
        return { kind: "lava", block: "lava", cell: hazard.pos };
      }
      if (hazard.kind === "submersion") {
        waterCell ??= {
          x: Math.floor(to.x),
          y: Math.floor(to.y),
          z: Math.floor(to.z),
        };
        continue;
      }
      if (hazard.kind === "water_contact" || hazard.kind === "bubble_column") {
        if (
          hazardIntersectsBody(hazard.pos, to, halfWidth, bodyHeight) ||
          (steppingUp && from !== undefined && hazardIntersectsBody(hazard.pos, from, halfWidth, bodyHeight))
        ) {
          waterCell ??= hazard.pos;
        }
      }
    }
  }
  if (readCell !== undefined) {
    // `evaluateLandTransition` omits liquid and contact-block hazards; inspect
    // the observed destination, movement sweep, and step-up source.
    if (from !== undefined && edgeKind !== "jump" && edgeKind !== "ladder") {
      const dropping = to.y < from.y - GATE_EPS;
      if (dropping || to.y > from.y + GATE_EPS) {
        const startBounds = gateBodyAabb(from, halfWidth, bodyHeight);
        const bend = dropping ? { ...to, y: from.y } : { ...from, y: to.y };
        const bendBounds = gateBodyAabb(bend, halfWidth, bodyHeight);
        const legs = [
          gateUnionAabb(startBounds, bendBounds),
          gateUnionAabb(bendBounds, gateBodyAabb(to, halfWidth, bodyHeight)),
        ];
        let sweptWaterCell: MinecraftRouteVec3 | null = null;
        for (const bounds of legs) {
          // Descending through the shaft should report the surface contact
          // before submerged plants at the landing.
          for (let y = Math.floor(bounds.maxY - GATE_EPS); y >= Math.floor(bounds.minY + GATE_EPS); y -= 1) {
            for (let x = Math.floor(bounds.minX + GATE_EPS); x <= Math.floor(bounds.maxX - GATE_EPS); x += 1) {
              for (let z = Math.floor(bounds.minZ + GATE_EPS); z <= Math.floor(bounds.maxZ - GATE_EPS); z += 1) {
                const cell = { x, y, z };
                if (hazardIntersectsBody(cell, from, halfWidth, bodyHeight)) continue;
                const hit = cellLandHazard(readCell(x, y, z));
                if (hit?.kind === "lava") return { ...hit, cell };
                if (hit?.kind === "hazard") blockHazard ??= { ...hit, cell };
                if (hit?.kind === "water") sweptWaterCell ??= cell;
              }
            }
          }
        }
        waterCell = sweptWaterCell ?? waterCell;
      }
    }
    const toHazard = bodyHazardAt(to, halfWidth, bodyHeight, readCell, true);
    if (toHazard !== null) {
      if (toHazard.kind === "lava") return toHazard;
      if (toHazard.kind === "hazard") blockHazard ??= toHazard;
      else waterCell ??= toHazard.cell;
    }
    if (from !== undefined && edgeKind === "jump") {
      const minSweepY = Math.floor(Math.min(from.y, to.y) + GATE_EPS);
      const maxSweepY = Math.floor(Math.max(from.y + GATE_JUMP_APEX, to.y) + bodyHeight - GATE_EPS);
      const startBounds = gateBodyAabb(from, halfWidth, bodyHeight);
      const startMinX = Math.floor(startBounds.minX + GATE_EPS);
      const startMaxX = Math.floor(startBounds.maxX - GATE_EPS);
      const startMinY = Math.floor(startBounds.minY + GATE_EPS);
      const startMaxY = Math.floor(startBounds.maxY - GATE_EPS);
      const startMinZ = Math.floor(startBounds.minZ + GATE_EPS);
      const startMaxZ = Math.floor(startBounds.maxZ - GATE_EPS);
      const dx = to.x - from.x;
      const dz = to.z - from.z;
      const padding = Math.max(0, halfWidth - GATE_EPS);
      const minX = Math.floor(Math.min(from.x, to.x) - padding);
      const maxX = Math.floor(Math.max(from.x, to.x) + padding);
      const minZ = Math.floor(Math.min(from.z, to.z) - padding);
      const maxZ = Math.floor(Math.max(from.z, to.z) + padding);
      for (let x = minX; x <= maxX; x += 1) {
        for (let z = minZ; z <= maxZ; z += 1) {
          const inStartColumn = x >= startMinX && x <= startMaxX && z >= startMinZ && z <= startMaxZ;

          // Clip the center segment against the cell expanded by the body's half-width.
          const xEnter = dx === 0 ? 0 : ((dx > 0 ? x - padding : x + 1 + padding) - from.x) / dx;
          const xExit = dx === 0 ? 1 : ((dx > 0 ? x + 1 + padding : x - padding) - from.x) / dx;
          const zEnter = dz === 0 ? 0 : ((dz > 0 ? z - padding : z + 1 + padding) - from.z) / dz;
          const zExit = dz === 0 ? 1 : ((dz > 0 ? z + 1 + padding : z - padding) - from.z) / dz;
          if (Math.max(0, xEnter, zEnter) >= Math.min(1, xExit, zExit)) continue;

          for (let y = minSweepY; y <= maxSweepY; y += 1) {
            if (inStartColumn && y >= startMinY && y <= startMaxY) continue;
            const hit = cellLandHazard(readCell(x, y, z));
            if (hit?.kind === "lava") return { kind: "lava", block: "lava", cell: { x, y, z } };
            if (hit?.kind === "hazard") blockHazard ??= { kind: "hazard", block: hit.block, cell: { x, y, z } };
          }
        }
      }
    } else if (from !== undefined) {
      const fromCellX = Math.floor(from.x);
      const fromCellZ = Math.floor(from.z);
      const toCellX = Math.floor(to.x);
      const toCellZ = Math.floor(to.z);
      if (Math.abs(toCellX - fromCellX) === 1 && Math.abs(toCellZ - fromCellZ) === 1) {
        const minCornerY = Math.floor(Math.min(from.y, to.y) + GATE_EPS);
        const maxCornerY = Math.floor(Math.max(from.y, to.y) + bodyHeight - GATE_EPS);
        const cornerFloorY = Math.floor(Math.min(from.y, to.y) - GATE_EPS);
        for (const [cx, cz] of [
          [toCellX, fromCellZ],
          [fromCellX, toCellZ],
        ] as const) {
          for (let y = minCornerY; y <= maxCornerY; y += 1) {
            const hit = cellLandHazard(readCell(cx, y, cz));
            if (hit === null) continue;
            if (hit.kind === "lava") return { kind: "lava", block: "lava", cell: { x: cx, y, z: cz } };
            if (hit.kind === "hazard") blockHazard ??= { kind: "hazard", block: hit.block, cell: { x: cx, y, z: cz } };
            else waterCell ??= { x: cx, y, z: cz };
          }
          if (cornerFloorY < minCornerY) {
            const supportHit = cellLandHazard(readCell(cx, cornerFloorY, cz));
            if (supportHit?.kind === "hazard") {
              blockHazard ??= { kind: "hazard", block: supportHit.block, cell: { x: cx, y: cornerFloorY, z: cz } };
            }
          }
        }
      }
    }
    if (steppingUp && from !== undefined) {
      const fromFluid = bodyHazardAt(from, halfWidth, bodyHeight, readCell, false);
      if (fromFluid !== null) {
        if (fromFluid.kind === "lava") return fromFluid;
        if (fromFluid.kind === "water") waterCell ??= fromFluid.cell;
      }
    }
  }
  if (blockHazard !== null) return blockHazard;
  return waterCell === null ? null : { kind: "water", block: "water", cell: waterCell };
}

/**
 * Mirrors prismarine-physics's +0.6m auto-step lift when stepping up from a
 * recessed/lower surface onto a higher surface (0 < dy <= 0.6). If the
 * departure column lacks a low ceiling to clamp the lift, a target-column
 * ceiling overlapping `[to.y + bodyHeight, liftedY + bodyHeight]` blocks the
 * step even though the landed stance would clear it.
 */
function autoStepCeilingBlocker(
  from: MinecraftRouteVec3 | undefined,
  to: MinecraftRouteVec3,
  halfWidth: number,
  bodyHeight: number,
  readCell: (x: number, y: number, z: number) => SpatialCellView,
  readNeighbor: NeighborRead,
  shapeProvider: MinecraftRouteSearchRequest["rules"]["shapeProvider"]
): { readonly block: string; readonly cell: MinecraftRouteVec3 } | null {
  const stepLift = 0.6;
  if (from === undefined || to.y <= from.y + GATE_EPS || to.y - from.y > stepLift + GATE_EPS) {
    return null;
  }
  const fromBounds = gateBodyAabb(from, halfWidth, bodyHeight);
  const headTop = from.y + bodyHeight;
  let departureCeilingY = Infinity;
  for (let x = Math.floor(fromBounds.minX + GATE_EPS); x <= Math.floor(fromBounds.maxX - GATE_EPS); x += 1) {
    for (let z = Math.floor(fromBounds.minZ + GATE_EPS); z <= Math.floor(fromBounds.maxZ - GATE_EPS); z += 1) {
      for (let y = Math.floor(headTop); y <= Math.floor(headTop + stepLift); y += 1) {
        const view = readCell(x, y, z);
        if (!view.observed) continue;
        const resolved = shapeProvider.resolve(view.evidence.observation.state, { x, y, z }, readNeighbor);
        if (resolved.kind !== "shape") continue;
        for (const box of resolved.shape.boxes) {
          if (
            fromBounds.maxX <= x + box.minX + GATE_EPS ||
            fromBounds.minX >= x + box.maxX - GATE_EPS ||
            fromBounds.maxZ <= z + box.minZ + GATE_EPS ||
            fromBounds.minZ >= z + box.maxZ - GATE_EPS
          ) {
            continue;
          }
          const bottom = y + box.minY;
          if (bottom >= headTop - GATE_EPS && bottom < departureCeilingY) {
            departureCeilingY = bottom;
          }
        }
      }
    }
  }
  const liftedY = Math.min(from.y + stepLift, departureCeilingY - bodyHeight);
  if (liftedY <= to.y + GATE_EPS) return null;
  const landedTop = to.y + bodyHeight;
  const liftedTop = liftedY + bodyHeight;
  const toBounds = gateBodyAabb(to, halfWidth, bodyHeight);
  for (let x = Math.floor(toBounds.minX + GATE_EPS); x <= Math.floor(toBounds.maxX - GATE_EPS); x += 1) {
    for (let z = Math.floor(toBounds.minZ + GATE_EPS); z <= Math.floor(toBounds.maxZ - GATE_EPS); z += 1) {
      for (let y = Math.floor(landedTop); y <= Math.floor(liftedTop - GATE_EPS); y += 1) {
        const view = readCell(x, y, z);
        if (!view.observed) continue;
        const resolved = shapeProvider.resolve(view.evidence.observation.state, { x, y, z }, readNeighbor);
        if (resolved.kind !== "shape") continue;
        for (const box of resolved.shape.boxes) {
          if (
            toBounds.maxX <= x + box.minX + GATE_EPS ||
            toBounds.minX >= x + box.maxX - GATE_EPS ||
            toBounds.maxZ <= z + box.minZ + GATE_EPS ||
            toBounds.minZ >= z + box.maxZ - GATE_EPS
          ) {
            continue;
          }
          const bottom = y + box.minY;
          if (bottom >= landedTop - GATE_EPS && bottom < liftedTop - GATE_EPS) {
            return {
              block: view.evidence.observation.state.name.replace(/^minecraft:/, ""),
              cell: Object.freeze({ x, y, z }),
            };
          }
        }
      }
    }
  }
  return null;
}

function gateUnionAabb(a: GateAabb, b: GateAabb): GateAabb {
  return {
    minX: Math.min(a.minX, b.minX),
    maxX: Math.max(a.maxX, b.maxX),
    minY: Math.min(a.minY, b.minY),
    maxY: Math.max(a.maxY, b.maxY),
    minZ: Math.min(a.minZ, b.minZ),
    maxZ: Math.max(a.maxZ, b.maxZ),
  };
}

/**
 * Checks footprint coverage, explicit staleness, and optionally the observer
 * session for current-evidence navigation.
 *
 * This gate mirrors `@ludensagent/minecraft-3d-memory`'s exact positive-overlap cell
 * convention (`GATE_EPS`) and per-kind corridor geometry (separate legs for
 * `step` and `drop` plus start/end support faces) and inspects only those
 * neighbour cells actually consulted by `shapeProvider`.
 */
function evidenceGate(
  runtime: SpatialReadRuntime,
  dim: string,
  kind: MinecraftRouteMovementKind,
  from: MinecraftRouteVec3,
  to: MinecraftRouteVec3,
  now: number,
  bodyWidth: number,
  bodyHeight: number,
  shapeProvider?: {
    readonly resolve: (
      state: { readonly name: string; readonly properties: Record<string, string> },
      cell: MinecraftRouteVec3,
      read: NeighborRead
    ) => unknown;
  },
  cellAt = cachedCellReader(runtime.map, dim, from)
): EvidenceGateFailure | null {
  const halfWidth = Math.max(0, bodyWidth) / 2;
  const required = new Map<string, MinecraftRouteVec3>();
  let overflow = false;
  const MAX_GATE_CELLS = 4096;

  const addRange = (
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    minZ: number,
    maxZ: number
  ): void => {
    if (overflow) return;
    if (minX > maxX || minY > maxY || minZ > maxZ) return;
    const count = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
    if (!Number.isSafeInteger(count) || count > MAX_GATE_CELLS) {
      overflow = true;
      return;
    }
    for (let cx = minX; cx <= maxX; cx += 1) {
      for (let cy = minY; cy <= maxY; cy += 1) {
        for (let cz = minZ; cz <= maxZ; cz += 1) {
          const key = `${cx},${cy},${cz}`;
          if (required.has(key)) continue;
          if (required.size >= MAX_GATE_CELLS) {
            overflow = true;
            return;
          }
          required.set(key, Object.freeze({ x: cx, y: cy, z: cz }));
        }
      }
    }
  };

  const addAabb = (aabb: GateAabb): void => {
    addRange(
      Math.floor(aabb.minX + GATE_EPS),
      Math.floor(aabb.maxX - GATE_EPS),
      Math.floor(aabb.minY + GATE_EPS),
      Math.floor(aabb.maxY - GATE_EPS),
      Math.floor(aabb.minZ + GATE_EPS),
      Math.floor(aabb.maxZ - GATE_EPS)
    );
  };

  const addSupport = (feet: MinecraftRouteVec3): void => {
    addRange(
      Math.floor(feet.x - halfWidth + GATE_EPS),
      Math.floor(feet.x + halfWidth - GATE_EPS),
      Math.floor(feet.y - GATE_EPS),
      Math.floor(feet.y + GATE_EPS),
      Math.floor(feet.z - halfWidth + GATE_EPS),
      Math.floor(feet.z + halfWidth - GATE_EPS)
    );
  };

  switch (kind) {
    case "walk": {
      addAabb(
        gateUnionAabb(
          gateBodyAabb(from, halfWidth, bodyHeight),
          gateBodyAabb(to, halfWidth, bodyHeight)
        )
      );
      const horizontal = Math.hypot(to.x - from.x, to.z - from.z);
      const stepSize = Math.max(0.25, Math.min(0.5, bodyWidth > 0 ? bodyWidth / 2 : 0.5));
      const samples = Math.max(1, Math.ceil(horizontal / stepSize));
      if (samples > MAX_GATE_CELLS) {
        overflow = true;
        break;
      }
      for (let index = 0; index <= samples && !overflow; index += 1) {
        const t = index / samples;
        addSupport({
          x: from.x + (to.x - from.x) * t,
          y: from.y + (to.y - from.y) * t,
          z: from.z + (to.z - from.z) * t,
        });
      }
      break;
    }
    case "step": {
      const lifted = { x: from.x, y: to.y, z: from.z };
      addAabb(
        gateUnionAabb(
          gateBodyAabb(from, halfWidth, bodyHeight),
          gateBodyAabb(lifted, halfWidth, bodyHeight)
        )
      );
      addAabb(
        gateUnionAabb(
          gateBodyAabb(lifted, halfWidth, bodyHeight),
          gateBodyAabb(to, halfWidth, bodyHeight)
        )
      );
      addSupport(from);
      addSupport(to);
      break;
    }
    case "drop": {
      const ledge = { x: to.x, y: from.y, z: to.z };
      addAabb(
        gateUnionAabb(
          gateBodyAabb(from, halfWidth, bodyHeight),
          gateBodyAabb(ledge, halfWidth, bodyHeight)
        )
      );
      addAabb(
        gateUnionAabb(
          gateBodyAabb(ledge, halfWidth, bodyHeight),
          gateBodyAabb(to, halfWidth, bodyHeight)
        )
      );
      addSupport(from);
      addSupport(to);
      break;
    }
    case "jump": {
      // Matches `jumpEnvelope` in `@ludensagent/minecraft-3d-memory`: same-height
      // parabolic arc anchored at `from.y` with apex `from.y + GATE_JUMP_APEX`.
      addAabb({
        minX: Math.min(from.x, to.x) - halfWidth,
        maxX: Math.max(from.x, to.x) + halfWidth,
        minY: from.y,
        maxY: from.y + GATE_JUMP_APEX + bodyHeight,
        minZ: Math.min(from.z, to.z) - halfWidth,
        maxZ: Math.max(from.z, to.z) + halfWidth,
      });
      addSupport(from);
      addSupport(to);
      break;
    }
    case "ladder": {
      addAabb(
        gateUnionAabb(
          gateBodyAabb(from, halfWidth, bodyHeight),
          gateBodyAabb(to, halfWidth, bodyHeight)
        )
      );
      break;
    }
  }

  const capacityFailure = (): EvidenceGateFailure =>
    Object.freeze({
      status: "INCOMPLETE" as const,
      reasons: Object.freeze([
        Object.freeze({
          kind: "capacity",
          detail: "transition touches more cells than the freshness gate accepts",
          cells: Object.freeze([] as MinecraftRouteVec3[]),
        }),
      ]),
    });

  if (overflow || required.size > MAX_GATE_CELLS) {
    return capacityFailure();
  }

  const staleCells: MinecraftRouteVec3[] = [];
  const staleKeys = new Set<string>();
  const incompleteCells: MinecraftRouteVec3[] = [];
  const incompleteKeys = new Set<string>();
  const unknownCells: MinecraftRouteVec3[] = [];
  const recordStale = (cell: MinecraftRouteVec3): void => {
    const key = `${cell.x},${cell.y},${cell.z}`;
    if (staleKeys.has(key)) return;
    staleKeys.add(key);
    staleCells.push(cell);
  };
  const recordIncomplete = (cell: MinecraftRouteVec3): void => {
    const key = `${cell.x},${cell.y},${cell.z}`;
    if (incompleteKeys.has(key)) return;
    incompleteKeys.add(key);
    incompleteCells.push(cell);
  };
  const copyState = (state: {
    readonly name: string;
    readonly properties: Readonly<Record<string, string>>;
  }) => ({
    name: state.name,
    properties: { ...state.properties },
  });

  const neighborChecked = new Set<string>();
  const neighborRead: NeighborRead = {
    cell(nx, ny, nz) {
      const pos = Object.freeze({ x: nx, y: ny, z: nz });
      const key = `${nx},${ny},${nz}`;
      if (!required.has(key) && !neighborChecked.has(key)) {
        if (required.size + neighborChecked.size >= MAX_GATE_CELLS) {
          overflow = true;
          return { pos, kind: "unobserved" };
        }
        neighborChecked.add(key);
      }
      const view = cellAt(nx, ny, nz);
      if (!view.observed) {
        return { pos, kind: "unobserved" };
      }
      const { evidence } = view;
      const fresh = evidenceFresh(runtime, evidence);
      if (!fresh) {
        recordStale(pos);
      }
      if (!evidence.observation.stateComplete) {
        recordIncomplete(pos);
        return { pos, kind: "incomplete" };
      }
      if (!fresh) {
        return {
          pos,
          kind: "stale",
          reason: evidence.freshness === "STALE" ? "stale" : "session",
        };
      }
      return {
        pos,
        kind: "observed",
        state: copyState(evidence.observation.state),
      };
    },
  };

  for (const cell of required.values()) {
    if (overflow) break;
    const view = cellAt(cell.x, cell.y, cell.z);
    if (!view.observed) {
      unknownCells.push(cell);
      continue;
    }
    const { evidence } = view;
    if (!evidenceFresh(runtime, evidence)) {
      recordStale(cell);
      continue;
    }
    if (!evidence.observation.stateComplete) {
      recordIncomplete(cell);
      continue;
    }
    if (shapeProvider !== undefined) {
      shapeProvider.resolve(
        copyState(evidence.observation.state),
        cell,
        neighborRead
      );
    }
  }

  if (overflow) {
    return capacityFailure();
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
  if (incompleteCells.length > 0) {
    return Object.freeze({
      status: "INCOMPLETE" as const,
      reasons: Object.freeze([
        Object.freeze({
          kind: "incomplete_state",
          detail: "required body/edge evidence lacks complete block state",
          cells: Object.freeze(incompleteCells.slice(0, 8)),
        }),
      ]),
    });
  }
  return null;
}

function hasFractionalSupportHeight(feet: MinecraftRouteVec3): boolean {
  return feet.y - Math.floor(feet.y) > FEET_CELL_SURFACE_TOLERANCE;
}

function* cellsInGateAabb(bounds: GateAabb) {
  for (let x = Math.floor(bounds.minX + GATE_EPS); x <= Math.floor(bounds.maxX - GATE_EPS); x += 1) {
    for (let z = Math.floor(bounds.minZ + GATE_EPS); z <= Math.floor(bounds.maxZ - GATE_EPS); z += 1) {
      for (let y = Math.floor(bounds.minY + GATE_EPS); y <= Math.floor(bounds.maxY - GATE_EPS); y += 1) {
        yield { x, y, z };
      }
    }
  }
}

function stanceSupportCells(feet: MinecraftRouteVec3, halfWidth: number) {
  return cellsInGateAabb(gateBodyAabb({ ...feet, y: Math.floor(feet.y) - 1 }, halfWidth, 1));
}

function supportCells(feet: MinecraftRouteVec3, halfWidth: number, minY = Math.floor(feet.y - GATE_EPS)) {
  return cellsInGateAabb({
    ...gateBodyAabb(feet, halfWidth, 0),
    minY, maxY: Math.floor(feet.y + GATE_EPS) + 1,
  });
}

function overlapsFootprint(
  feet: MinecraftRouteVec3, halfWidth: number, cell: MinecraftRouteVec3,
  face: Pick<GateAabb, "minX" | "maxX" | "minZ" | "maxZ">
): boolean {
  return cell.x + face.maxX > feet.x - halfWidth + GATE_EPS &&
    cell.x + face.minX < feet.x + halfWidth - GATE_EPS &&
    cell.z + face.maxZ > feet.z - halfWidth + GATE_EPS &&
    cell.z + face.minZ < feet.z + halfWidth - GATE_EPS;
}

/** A landing must have support in the destination column on each moved axis. */
function missingDestinationHalfSpaceSupport(
  from: MinecraftRouteVec3,
  to: MinecraftRouteVec3,
  halfWidth: number,
  read: NeighborRead,
  shapeProvider: MinecraftRouteSearchRequest["rules"]["shapeProvider"]
): MinecraftRouteVec3 | null {
  if (!(halfWidth > 0 && halfWidth <= 0.5)) return null;
  const tx = Math.floor(to.x);
  const tz = Math.floor(to.z);
  const movedX = tx !== Math.floor(from.x);
  const movedZ = tz !== Math.floor(from.z);
  if (!movedX && !movedZ) return null;

  const floorY = Math.floor(to.y) - 1;
  // Fast path: full-cube non-fluid support directly under (tx, floorY, tz) at integer to.y.
  if (Math.abs(floorY + 1 - to.y) <= GATE_EPS) {
    const directView = read.cell(tx, floorY, tz);
    if (directView.kind !== "observed") return null;
    const directResolved = shapeProvider.resolve(directView.state, directView.pos, read);
    if (directResolved.kind !== "shape") return null;
    if (
      !FLUID_BLOCKS.has(stripMinecraftPrefix(directView.state.name)) &&
      directView.state.properties.waterlogged !== "true"
    ) {
      const faces = directResolved.shape.supportFaces;
      if (
        faces.length === 1 &&
        faces[0]!.top === 1 &&
        faces[0]!.minX <= 0 &&
        faces[0]!.maxX >= 1 &&
        faces[0]!.minZ <= 0 &&
        faces[0]!.maxZ >= 1
      ) {
        return null;
      }
    }
  }
  const minLateralOverlap = Math.min(MIN_LATERAL_OVERHANG_SUPPORT, halfWidth) - GATE_EPS;
  for (const cell of supportCells(to, halfWidth, floorY)) {
    const lateralX = cell.x !== tx;
    const lateralZ = cell.z !== tz;
    if ((movedX && lateralX) || (movedZ && lateralZ)) continue;
    const view = read.cell(cell.x, cell.y, cell.z);
    if (view.kind !== "observed") return null;
    const resolved = shapeProvider.resolve(view.state, view.pos, read);
    if (resolved.kind !== "shape") return null;
    if (FLUID_BLOCKS.has(stripMinecraftPrefix(view.state.name)) ||
        view.state.properties.waterlogged === "true") continue;
    const supportsLanding = (face: (typeof resolved.shape.supportFaces)[number], baseY: number) =>
      Math.abs(baseY + face.top - to.y) <= GATE_EPS &&
      overlapsFootprint(to, halfWidth, cell, face) &&
      (!lateralX || Math.min(to.x + halfWidth, cell.x + face.maxX) -
        Math.max(to.x - halfWidth, cell.x + face.minX) >= minLateralOverlap) &&
      (!lateralZ || Math.min(to.z + halfWidth, cell.z + face.maxZ) -
        Math.max(to.z - halfWidth, cell.z + face.minZ) >= minLateralOverlap);
    if (resolved.shape.supportFaces.some(face => supportsLanding(face, cell.y))) return null;
    // The base provider exposes fence and wall tops as protruding collision boxes.
    if (cell.y === floorY && to.y > floorY + 1 &&
        protrudingSupportFacesOf(resolved.shape).some(face => supportsLanding(face, cell.y + 1))) return null;
  }
  return Object.freeze({ x: tx, y: floorY, z: tz });
}

function sameFlooredEdge(
  left: Pick<RawRouteBoundary, "from" | "to">,
  right: Pick<RawRouteBoundary, "from" | "to">
): boolean {
  return (["x", "y", "z"] as const).every(axis =>
    Math.floor(left.from[axis]) === Math.floor(right.from[axis]) &&
    Math.floor(left.to[axis]) === Math.floor(right.to[axis])
  );
}

function missingDestinationSupportDetail(cell: MinecraftRouteVec3): string {
  return `missing support at (${cell.x}, ${cell.y}, ${cell.z}) in destination cell`;
}

const EMPTY_PORTAL_SHAPE = Object.freeze({
  boxes: Object.freeze([]),
  supportFaces: Object.freeze([]),
});

function isPortalUnsupportedBoundary(boundary: RawRouteBoundary): boolean {
  return (
    boundary.status === "UNSUPPORTED" &&
    boundary.reason.includes(PORTAL_UNSUPPORTED_DETAIL_PREFIX)
  );
}

function targetOverlapsPortal(
  target: MinecraftRouteVec3,
  halfWidth: number,
  height: number,
  read: NeighborRead
): boolean {
  const cells =
    halfWidth > 0 && height > 0
      ? cellsInGateAabb(gateBodyAabb(target, halfWidth, height))
      : [
          { x: Math.floor(target.x), y: feetCellY(target.y), z: Math.floor(target.z) },
          { x: Math.floor(target.x), y: feetCellY(target.y) + 1, z: Math.floor(target.z) },
        ];
  for (const cell of cells) {
    const view = read.cell(cell.x, cell.y, cell.z);
    if (view.kind !== "observed") continue;
    if (PORTAL_BLOCKS.has(view.state.name.replace(/^minecraft:/, ""))) {
      return true;
    }
  }
  return false;
}

function bodyOverlapsCells(
  feet: MinecraftRouteVec3,
  halfWidth: number,
  height: number,
  cells: ReadonlySet<string>
): boolean {
  if (cells.size === 0) return false;
  for (const cell of cellsInGateAabb(gateBodyAabb(feet, halfWidth, height))) {
    if (cells.has(`${cell.x},${cell.y},${cell.z}`)) return true;
  }
  return false;
}

/**
 * Allows a body that is already standing inside a portal block (e.g. right
 * after a Nether portal crossing) to step out of its currently occupied portal
 * cells without making any other portal cell walkable or allowing re-entry.
 */
function rulesWithStancePortalExit(
  runtime: SpatialReadRuntime,
  feet: MinecraftRouteVec3,
  halfWidth: number,
  height: number,
  rules: MinecraftRouteSearchRequest["rules"],
  cellAt: (x: number, y: number, z: number) => SpatialCellView,
  remembered = false
): {
  readonly rules: MinecraftRouteSearchRequest["rules"];
  readonly occupiedPortalCells: ReadonlySet<string>;
} {
  const occupied = new Set<string>();
  if (!(halfWidth > 0 && halfWidth <= 0.5 && height > 0)) {
    return { rules, occupiedPortalCells: occupied };
  }
  const read = neighborRead(runtime, cellAt, remembered);
  for (const cell of cellsInGateAabb(gateBodyAabb(feet, halfWidth, height))) {
    const view = read.cell(cell.x, cell.y, cell.z);
    if (view.kind !== "observed") continue;
    const normalized = view.state.name.replace(/^minecraft:/, "");
    if (PORTAL_BLOCKS.has(normalized)) {
      occupied.add(`${cell.x},${cell.y},${cell.z}`);
    }
  }
  if (occupied.size === 0) {
    return { rules, occupiedPortalCells: occupied };
  }
  const base = rules.shapeProvider;
  return {
    occupiedPortalCells: occupied,
    rules: Object.freeze({
      ...rules,
      shapeProvider: Object.freeze({
        version: `${base.version}+stance-portal-exit/${[...occupied].sort().join(";")}`,
        resolve(
          state: Parameters<typeof base.resolve>[0],
          cell: MinecraftRouteVec3,
          neighbor: NeighborRead
        ) {
          if (
            state !== null &&
            typeof state === "object" &&
            typeof state.name === "string" &&
            occupied.has(`${cell.x},${cell.y},${cell.z}`) &&
            PORTAL_BLOCKS.has(state.name.replace(/^minecraft:/, ""))
          ) {
            return Object.freeze({ kind: "shape" as const, shape: EMPTY_PORTAL_SHAPE });
          }
          return base.resolve(state, cell, neighbor);
        },
      }),
    }),
  };
}

/** Projects only the independently confirmed support under the starting stance. */
function rulesWithStanceSupport(
  runtime: SpatialReadRuntime, feet: MinecraftRouteVec3, halfWidth: number,
  rules: MinecraftRouteSearchRequest["rules"],
  cellAt: (x: number, y: number, z: number) => SpatialCellView,
  remembered = false
): MinecraftRouteSearchRequest["rules"] {
  if (!hasFractionalSupportHeight(feet) || !(halfWidth > 0 && halfWidth <= 0.5)) return rules;
  const y = Math.floor(feet.y);
  const confirmed = new Set<string>();
  const read = neighborRead(runtime, cellAt, remembered);
  const base = rules.shapeProvider;
  const matches = (top: number) => Math.abs(y + top - feet.y) <= 0.05;
  for (const cell of stanceSupportCells(feet, halfWidth)) {
    const below = read.cell(cell.x, cell.y, cell.z);
    if (below.kind !== "observed") continue;
    const resolved = base.resolve(below.state, below.pos, read);
    if (resolved.kind === "shape" && protrudingSupportFacesOf(resolved.shape).some(face =>
      matches(face.top) && overlapsFootprint(feet, halfWidth, cell, face))) {
      confirmed.add([cell.x, y, cell.z].join(","));
    }
  }
  if (confirmed.size === 0) return rules;
  return Object.freeze({
    ...rules,
    shapeProvider: Object.freeze({
      version: base.version + "+stance-support/" + [...confirmed].sort().join(";"),
      resolve(state: Parameters<typeof base.resolve>[0], cell: MinecraftRouteVec3, read: NeighborRead) {
        const resolved = base.resolve(state, cell, read);
        if (resolved.kind !== "shape" || cell.y !== y || !confirmed.has([cell.x, y, cell.z].join(","))) return resolved;
        const below = read.cell(cell.x, y - 1, cell.z);
        if (below.kind !== "observed") return resolved;
        const support = base.resolve(below.state, below.pos, read);
        if (support.kind !== "shape") return support;
        const faces = protrudingSupportFacesOf(support.shape).filter(face => matches(face.top));
        return Object.freeze({ kind: "shape" as const, shape: Object.freeze({
          boxes: resolved.shape.boxes,
          supportFaces: Object.freeze([...resolved.shape.supportFaces, ...faces]),
        }) });
      },
    }),
  });
}

/** Verifies a short horizontal exit followed by a vertical landing. */
function evaluateSubCellDrop(
  runtime: SpatialReadRuntime, dim: string, from: MinecraftRouteVec3, to: MinecraftRouteVec3,
  now: number, width: number, height: number,
  shapeProvider: MinecraftRouteSearchRequest["rules"]["shapeProvider"],
  cellAt: (x: number, y: number, z: number) => SpatialCellView,
  preparation: MinecraftRoutePreparation | null
): MinecraftRouteTransitionVerdict {
  const dependencies = new Map<string, MinecraftRouteDependency>();
  const readCell = (x: number, y: number, z: number) => {
    const view = cellAt(x, y, z);
    if (view.observed) {
      const ref = runtime.map.sectionRef(dim, x, y, z)!;
      const section = sectionKeyOf(dim, x, y, z);
      const key = sectionId(section);
      const validUntil = Math.min(dependencies.get(key)?.validUntil ?? Infinity, view.evidence.validUntil);
      dependencies.set(key, Object.freeze({
        section, revision: ref.revision, residency: "resident",
        generation: runtime.map.residencyGeneration(dim, section.cx, section.cz, section.sy), validUntil,
      }));
    }
    return view;
  };
  const verdict = (status: MinecraftRouteTransitionStatus, reasons: readonly MinecraftRouteTransitionReason[] = [],
    hazards: readonly MinecraftRouteHazard[] = []): MinecraftRouteTransitionVerdict => Object.freeze({
    status, assurance: "geometry_only", executable: false, kind: "drop",
    from: frozenPoint(from), to: frozenPoint(to), reasons: Object.freeze(reasons),
    hazards: Object.freeze(hazards), dependencies: Object.freeze([...dependencies.values()]),
    validUntil: status === "OPEN" ? Math.min(...[...dependencies.values()].map(dep => dep.validUntil)) : now,
    evaluatedAt: now, preparation,
  });
  const reject = (status: MinecraftRouteTransitionStatus, kind: string, detail: string, cell: MinecraftRouteVec3) =>
    verdict(status, [Object.freeze({ kind, detail, cells: Object.freeze([frozenPoint(cell)]) })]);
  const gate = evidenceGate(runtime, dim, "drop", from, to, now, width, height, shapeProvider, readCell);
  if (gate !== null) return verdict(gate.status, gate.reasons);

  const half = width / 2;
  const ledge = { ...to, y: from.y };
  const read = neighborRead(runtime, readCell);
  const resolve = (cell: MinecraftRouteVec3) => {
    const view = read.cell(cell.x, cell.y, cell.z);
    return view.kind === "observed" ? shapeProvider.resolve(view.state, view.pos, read) :
      { kind: "neighbor_gap" as const, view };
  };
  const shapeProblem = (resolved: Exclude<ReturnType<typeof resolve>, { kind: "shape" }>, cell: MinecraftRouteVec3) => {
    if (resolved.kind === "unsupported_shape") return reject("UNSUPPORTED", resolved.kind, resolved.detail, cell);
    const { view } = resolved;
    return reject(view.kind === "stale" ? "STALE" : view.kind === "incomplete" ? "INCOMPLETE" : "UNKNOWN",
      view.kind, "required drop geometry lacks current complete evidence", view.pos);
  };
  const fullCell = { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 };
  for (const [a, b] of [[from, ledge], [ledge, to]] as const) {
    const bounds = gateUnionAabb(gateBodyAabb(a, half, height), gateBodyAabb(b, half, height));
    const start = gateBodyAabb(a, half, height);
    const hits = (cell: MinecraftRouteVec3, box: UnitBox) => {
      let enter = 0;
      let exit = 1;
      for (const [min, max, delta, lo, hi] of [
        [start.minX, start.maxX, b.x - a.x, cell.x + box.minX, cell.x + box.maxX],
        [start.minY, start.maxY, b.y - a.y, cell.y + box.minY, cell.y + box.maxY],
        [start.minZ, start.maxZ, b.z - a.z, cell.z + box.minZ, cell.z + box.maxZ],
      ] as const) {
        if (delta === 0) {
          if (lo >= max - GATE_EPS || hi <= min + GATE_EPS) return false;
          continue;
        }
        const first = (lo - max) / delta;
        const last = (hi - min) / delta;
        enter = Math.max(enter, Math.min(first, last));
        exit = Math.min(exit, Math.max(first, last));
      }
      return exit - enter > GATE_EPS;
    };
    let sweptBlockHazard: LandHazardMatch | null = null;
    let sweptWater: LandHazardMatch | null = null;
    for (const cell of cellsInGateAabb(bounds)) {
      if (!hits(cell, fullCell)) continue;
      const hazard = cellLandHazard(readCell(cell.x, cell.y, cell.z));
      if (hazard === null) continue;
      if (hazard.kind === "lava") {
        return reject("BLOCKED", "lava_contact", "drop intersects lava", cell);
      }
      if (hazard.kind === "hazard") {
        sweptBlockHazard ??= { kind: "hazard", block: hazard.block, cell };
      } else {
        sweptWater ??= { kind: "water", block: hazard.block, cell };
      }
    }
    const sweptHazard = sweptBlockHazard ?? sweptWater;
    if (sweptHazard !== null) {
      return reject(
        "BLOCKED",
        sweptHazard.kind + "_contact",
        "drop intersects " + sweptHazard.block,
        sweptHazard.cell
      );
    }
    // Shapes may protrude into the swept body from the layer below its feet.
    for (const cell of cellsInGateAabb({ ...bounds, minY: Math.floor(bounds.minY + GATE_EPS) - 1 })) {
      const resolved = resolve(cell);
      if (resolved.kind !== "shape") {
        if (hits(cell, fullCell)) return shapeProblem(resolved, cell);
        continue;
      }
      if (resolved.shape.boxes.some(box => hits(cell, box))) {
        return reject("BLOCKED", "collision", "drop body intersects a collision box", cell);
      }
    }
  }
  for (const feet of [from, to]) {
    const cells = [...supportCells(feet, half)];
    let supportProblem: MinecraftRouteTransitionVerdict | undefined;
    const supported = cells.some(cell => {
      const resolved = resolve(cell);
      if (resolved.kind !== "shape") {
        supportProblem ??= shapeProblem(resolved, cell);
        return false;
      }
      return resolved.shape.supportFaces.some(face => Math.abs(cell.y + face.top - feet.y) <= GATE_EPS &&
        overlapsFootprint(feet, half, cell, face));
    });
    if (supported) continue;
    if (feet === from && hasFractionalSupportHeight(from)) {
      // Without a support witness, a gap below a fractional source could hide
      // the protruding face. Such cells are optional when a witness exists.
      for (const cell of stanceSupportCells(from, half)) {
        const view = read.cell(cell.x, cell.y, cell.z);
        if (view.kind !== "observed") supportProblem ??= shapeProblem({ kind: "neighbor_gap", view }, cell);
      }
    }
    return supportProblem ?? reject("BLOCKED", "missing_support",
      "no observed standable face at the exact required feet height", cells[0] ?? feet);
  }
  return verdict("OPEN", [], [mapHazard({
    kind: "fall", pos: to, basis: "derived", detail: "declared drop of " + (from.y - to.y) + " block(s)",
  })]);
}

/**
 * True when a fractional-Y body stance overlaps an observed climbable region
 * (e.g. vine, cave_vines, ladder, scaffolding) whose region covers `feet.y`.
 */
function isClimbableSuspension(
  runtime: SpatialReadRuntime,
  feet: MinecraftRouteVec3,
  halfWidth: number,
  body: Pick<MinecraftRouteSearchRequest["body"], "width" | "height" | "pose">,
  rules: MinecraftRouteSearchRequest["rules"],
  cellAt: (x: number, y: number, z: number) => SpatialCellView,
  remembered = false
): boolean {
  const climbProvider = rules.climbProvider;
  if (climbProvider === undefined || !hasFractionalSupportHeight(feet)) return false;
  const read = neighborRead(runtime, cellAt, remembered);
  const footCellY = Math.floor(feet.y);
  const bounds = gateBodyAabb({ ...feet, y: footCellY }, halfWidth, 0.5);
  for (const cell of cellsInGateAabb(bounds)) {
    const view = read.cell(cell.x, cell.y, cell.z);
    if (view.kind !== "observed") continue;
    const resolution = climbProvider.resolve(
      {
        state: view.state,
        cell: view.pos,
        body: { feet, width: body.width, height: body.height, pose: body.pose },
      },
      read
    );
    if (
      resolution.kind === "regions" &&
      resolution.regions.some(
        (region) => feet.y >= region.minFeetY - GATE_EPS && feet.y <= region.maxFeetY + GATE_EPS
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies a short climbable dismount from a fractional-Y vine/ladder/scaffolding
 * suspension down to an observed standable surface at or directly below the cell.
 */
function evaluateSubCellClimbDismount(
  runtime: SpatialReadRuntime,
  dim: string,
  from: MinecraftRouteVec3,
  to: MinecraftRouteVec3,
  now: number,
  width: number,
  height: number,
  rules: MinecraftRouteSearchRequest["rules"],
  cellAt: (x: number, y: number, z: number) => SpatialCellView,
  preparation: MinecraftRoutePreparation | null,
  remembered = false
): MinecraftRouteTransitionVerdict {
  const dependencies = new Map<string, MinecraftRouteDependency>();
  const readCell = (x: number, y: number, z: number) => {
    const view = cellAt(x, y, z);
    if (view.observed) {
      const ref = runtime.map.sectionRef(dim, x, y, z)!;
      const section = sectionKeyOf(dim, x, y, z);
      const key = sectionId(section);
      const validUntil = Math.min(dependencies.get(key)?.validUntil ?? Infinity, view.evidence.validUntil);
      dependencies.set(key, Object.freeze({
        section, revision: ref.revision, residency: "resident",
        generation: runtime.map.residencyGeneration(dim, section.cx, section.cz, section.sy), validUntil,
      }));
    }
    return view;
  };
  const verdict = (
    status: MinecraftRouteTransitionStatus,
    reasons: readonly MinecraftRouteTransitionReason[] = [],
    hazards: readonly MinecraftRouteHazard[] = []
  ): MinecraftRouteTransitionVerdict =>
    Object.freeze({
      status,
      assurance: "geometry_only",
      executable: false,
      kind: "ladder",
      from: frozenPoint(from),
      to: frozenPoint(to),
      reasons: Object.freeze(reasons),
      hazards: Object.freeze(hazards),
      dependencies: Object.freeze([...dependencies.values()]),
      validUntil:
        status === "OPEN" && dependencies.size > 0
          ? Math.min(...[...dependencies.values()].map((dep) => dep.validUntil))
          : now,
      evaluatedAt: now,
      preparation,
    });
  const reject = (
    status: MinecraftRouteTransitionStatus,
    kind: string,
    detail: string,
    cell: MinecraftRouteVec3
  ) => verdict(status, [Object.freeze({ kind, detail, cells: Object.freeze([frozenPoint(cell)]) })]);

  const half = width / 2;
  if (
    !isClimbableSuspension(
      runtime,
      from,
      half,
      { width, height, pose: "standing" },
      rules,
      readCell,
      remembered
    )
  ) {
    return reject(
      "BLOCKED",
      "not_climbable",
      "fractional climb dismount requires an observed climbable region at start",
      from
    );
  }
  if (!remembered) {
    const gate = evidenceGate(runtime, dim, "drop", from, to, now, width, height, rules.shapeProvider, readCell);
    if (gate !== null) return verdict(gate.status, gate.reasons);
  }
  const ledge = { ...to, y: from.y };
  const read = neighborRead(runtime, readCell, remembered);
  const resolve = (cell: MinecraftRouteVec3) => {
    const view = read.cell(cell.x, cell.y, cell.z);
    return view.kind === "observed"
      ? rules.shapeProvider.resolve(view.state, view.pos, read)
      : { kind: "neighbor_gap" as const, view };
  };
  const shapeProblem = (
    resolved: Exclude<ReturnType<typeof resolve>, { kind: "shape" }>,
    cell: MinecraftRouteVec3
  ) => {
    if (resolved.kind === "unsupported_shape") return reject("UNSUPPORTED", resolved.kind, resolved.detail, cell);
    const { view } = resolved;
    return reject(
      view.kind === "stale" ? "STALE" : view.kind === "incomplete" ? "INCOMPLETE" : "UNKNOWN",
      view.kind,
      "required climb dismount geometry lacks current complete evidence",
      view.pos
    );
  };
  const fullCell = { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 };
  for (const [a, b] of [[from, ledge], [ledge, to]] as const) {
    const bounds = gateUnionAabb(gateBodyAabb(a, half, height), gateBodyAabb(b, half, height));
    const start = gateBodyAabb(a, half, height);
    const hits = (cell: MinecraftRouteVec3, box: UnitBox) => {
      let enter = 0;
      let exit = 1;
      for (const [min, max, delta, lo, hi] of [
        [start.minX, start.maxX, b.x - a.x, cell.x + box.minX, cell.x + box.maxX],
        [start.minY, start.maxY, b.y - a.y, cell.y + box.minY, cell.y + box.maxY],
        [start.minZ, start.maxZ, b.z - a.z, cell.z + box.minZ, cell.z + box.maxZ],
      ] as const) {
        if (delta === 0) {
          if (lo >= max - GATE_EPS || hi <= min + GATE_EPS) return false;
          continue;
        }
        const first = (lo - max) / delta;
        const last = (hi - min) / delta;
        enter = Math.max(enter, Math.min(first, last));
        exit = Math.min(exit, Math.max(first, last));
      }
      return exit - enter > GATE_EPS;
    };
    let sweptBlockHazard: LandHazardMatch | null = null;
    let sweptWater: LandHazardMatch | null = null;
    for (const cell of cellsInGateAabb(bounds)) {
      if (!hits(cell, fullCell)) continue;
      const hazard = cellLandHazard(readCell(cell.x, cell.y, cell.z));
      if (hazard === null) continue;
      if (hazard.kind === "lava") {
        return reject("BLOCKED", "lava_contact", "climb dismount intersects lava", cell);
      }
      if (hazard.kind === "hazard") {
        sweptBlockHazard ??= { kind: "hazard", block: hazard.block, cell };
      } else {
        sweptWater ??= { kind: "water", block: hazard.block, cell };
      }
    }
    const sweptHazard = sweptBlockHazard ?? sweptWater;
    if (sweptHazard !== null) {
      return reject(
        "BLOCKED",
        sweptHazard.kind + "_contact",
        "climb dismount intersects " + sweptHazard.block,
        sweptHazard.cell
      );
    }
    for (const cell of cellsInGateAabb({ ...bounds, minY: Math.floor(bounds.minY + GATE_EPS) - 1 })) {
      const resolved = resolve(cell);
      if (resolved.kind !== "shape") {
        if (hits(cell, fullCell)) return shapeProblem(resolved, cell);
        continue;
      }
      if (resolved.shape.boxes.some((box) => hits(cell, box))) {
        return reject("BLOCKED", "collision", "climb dismount body intersects a collision box", cell);
      }
    }
  }
  const landingCells = [...supportCells(to, half)];
  let supportProblem: MinecraftRouteTransitionVerdict | undefined;
  const supported = landingCells.some((cell) => {
    const resolved = resolve(cell);
    if (resolved.kind !== "shape") {
      supportProblem ??= shapeProblem(resolved, cell);
      return false;
    }
    return resolved.shape.supportFaces.some(
      (face) => Math.abs(cell.y + face.top - to.y) <= GATE_EPS && overlapsFootprint(to, half, cell, face)
    );
  });
  if (!supported) {
    return (
      supportProblem ??
      reject(
        "BLOCKED",
        "missing_support",
        "no observed standable face at climb dismount landing",
        landingCells[0] ?? to
      )
    );
  }
  return verdict("OPEN", [], []);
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
  const dy = to.y - from.y;
  const kind = request.kind === "walk" && Math.abs(dy) > GATE_EPS &&
    Math.abs(dy) <= MAX_WALK_SURFACE_DELTA + GATE_EPS ? (dy > 0 ? "step" : "drop") : request.kind;

  return withPreparedSections(runtime, keys, request.signal, async (preparation) => {
    request.signal?.throwIfAborted();
    const cellAt = cachedCellReader(runtime.map, dim, bodyFeet);
    const supportRules = rulesWithStanceSupport(runtime, bodyFeet, request.body.width / 2, request.rules, cellAt);
    const portalExit = rulesWithStancePortalExit(
      runtime,
      bodyFeet,
      request.body.width / 2,
      request.body.height,
      supportRules,
      cellAt
    );
    if (
      portalExit.occupiedPortalCells.size > 0 &&
      bodyOverlapsCells(to, request.body.width / 2, request.body.height, portalExit.occupiedPortalCells)
    ) {
      return Object.freeze({
        status: "UNSUPPORTED" as const,
        assurance: "geometry_only" as const,
        executable: false as const,
        kind: request.kind,
        from: frozenPoint(from),
        to: frozenPoint(to),
        reasons: Object.freeze([
          Object.freeze({
            kind: "unsupported_shape",
            detail: "land movement cannot enter or remain inside a portal block",
            cells: Object.freeze([frozenPoint(to)]),
          }),
        ]),
        hazards: Object.freeze([] as MinecraftRouteHazard[]),
        dependencies: Object.freeze([] as MinecraftRouteDependency[]),
        validUntil: now,
        evaluatedAt: now,
        preparation,
      });
    }
    const rules = portalExit.rules;
    if (request.kind === "drop" && request.body.width > 0 && request.body.width <= 1 && request.body.height > 0 &&
        isSubCellDropGeometry(bodyFeet, to)) {
      return evaluateSubCellDrop(runtime, dim, bodyFeet, to, now, request.body.width, request.body.height,
        rules.shapeProvider, cellAt, preparation);
    }
    if (request.kind === "ladder" && request.body.width > 0 && request.body.width <= 1 && request.body.height > 0 &&
        isSubCellClimbDismountGeometry(bodyFeet, to)) {
      return evaluateSubCellClimbDismount(
        runtime,
        dim,
        bodyFeet,
        to,
        now,
        request.body.width,
        request.body.height,
        rules,
        cellAt,
        preparation,
        false
      );
    }
    const gate = evidenceGate(
      runtime,
      dim,
      kind,
      bodyFeet,
      to,
      now,
      request.body.width,
      request.body.height,
      rules.shapeProvider,
      cellAt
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
    const read = neighborRead(runtime, cellAt);
    let mapped: MinecraftRouteTransitionVerdict;
    let hazards: StepEvaluation["hazards"];
    if (kind === "walk") {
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
        rules.shapeProvider,
        now,
        { feetTolerance: 0.05 }
      );
      mapped = mapStepEvaluation(evaluation, preparation, read, rules.shapeProvider);
      hazards = evaluation.hazards;
    } else {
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
          kind,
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
        rules,
        now,
        resolveLandLimits()
      );
      mapped = mapLandEvaluation(evaluation, preparation, request.kind, read, rules.shapeProvider);
      hazards = evaluation.hazards;
    }
    if (mapped.status === "OPEN" && kind !== "ladder") {
      const hazard = disallowedFluidHazard(
        bodyFeet,
        to,
        hazards,
        request.body.width / 2,
        request.body.height,
        cellAt,
        kind
      );
      if (hazard !== null) {
        return Object.freeze({
          ...mapped,
          status: "BLOCKED" as const,
          executable: false as const,
          reasons: Object.freeze([Object.freeze({
            kind: `${hazard.kind}_contact`,
            detail: `${kind} intersects ${hazard.block}`,
            cells: Object.freeze([frozenPoint(hazard.cell)]),
          })]),
        });
      }
      const start = kind === "walk" ? from : request.plannedFrom ?? from;
      const cell = missingDestinationHalfSpaceSupport(start, to, request.body.width / 2, read, rules.shapeProvider);
      if (cell !== null) {
        return Object.freeze({
          ...mapped,
          status: "BLOCKED" as const,
          executable: false as const,
          reasons: Object.freeze([Object.freeze({
            kind: "missing_support",
            detail: missingDestinationSupportDetail(cell),
            cells: Object.freeze([frozenPoint(cell)]),
          })]),
        });
      }
    }
    return mapped;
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
  if (runtime.staleRestoredEvidence !== true) return true;
  return evidence.observation.sessionId === runtime.sessionId;
}

function neighborRead(
  runtime: SpatialReadRuntime,
  cellAt: (x: number, y: number, z: number) => SpatialCellView | undefined,
  remembered = false
): NeighborRead {
  return {
    cell(x: number, y: number, z: number) {
      const pos = Object.freeze({ x, y, z });
      const view = cellAt(x, y, z);
      if (!view?.observed) {
        return { pos, kind: "unobserved" as const };
      }
      if (!remembered && !evidenceFresh(runtime, view.evidence)) {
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

  interface FrontierCandidateColumn {
    readonly x: number;
    readonly z: number;
    readonly along: number;
    readonly lateral: number;
  }

  // Skip chunks that have never been observed in spatial memory (`no_record`
  // across all sections around `anchorY`) so `maxColumns` is spent on actual
  // observed corridors rather than unloaded void near `maxAlong`.
  const chunkObservedCache = new Map<string, boolean>();
  const chunkHasObservedSection = (x: number, z: number): boolean => {
    const cx = Math.floor(x / 16);
    const cz = Math.floor(z / 16);
    const cacheKey = `${cx},${cz}`;
    const cached = chunkObservedCache.get(cacheKey);
    if (cached !== undefined) return cached;
    let hasObserved = false;
    for (const key of columnSections(dim, x, z, anchorY)) {
      const residency = runtime.map.sectionResidency({
        worldId: runtime.map.worldId,
        dim: key.dim,
        cx: key.cx,
        cz: key.cz,
        sy: key.sy,
      }).residency;
      if (residency !== "no_record") {
        hasObserved = true;
        break;
      }
    }
    chunkObservedCache.set(cacheKey, hasObserved);
    return hasObserved;
  };

  const observedRows: FrontierCandidateColumn[][] = [];
  const seenColumns = new Set<string>();
  let totalObservedCandidates = 0;
  let skippedUnobservedColumns = 0;
  let truncated = false;
  for (
    let along = Math.floor(maxAlong);
    along > along0 + 1;
    along -= 1
  ) {
    const row: FrontierCandidateColumn[] = [];
    for (const lateral of lateralOrder) {
      const x = Math.floor(
        origin.x + bearing.x * along + side.x * lateral
      );
      const z = Math.floor(
        origin.z + bearing.z * along + side.z * lateral
      );
      const columnKey = `${x},${z}`;
      if (seenColumns.has(columnKey)) continue;
      seenColumns.add(columnKey);
      if (!chunkHasObservedSection(x, z)) {
        skippedUnobservedColumns += 1;
        continue;
      }
      row.push({ x, z, along, lateral });
      totalObservedCandidates += 1;
    }
    if (row.length > 0) {
      observedRows.push(row);
    }
  }

  const columns: FrontierCandidateColumn[] = [];
  if (maxColumns > 0) {
    if (totalObservedCandidates <= maxColumns) {
      for (const row of observedRows) {
        for (const col of row) columns.push(col);
      }
    } else {
      truncated = true;
      const avgColsPerRow = totalObservedCandidates / observedRows.length;
      const targetRows = Math.min(
        observedRows.length,
        Math.max(1, Math.round(Math.sqrt((maxColumns * observedRows.length) / Math.max(1, avgColsPerRow))))
      );
      const selectedRowIndices: number[] = [];
      if (targetRows === 1) {
        selectedRowIndices.push(0);
      } else {
        for (let i = 0; i < targetRows; i += 1) {
          const idx = Math.round((i * (observedRows.length - 1)) / (targetRows - 1));
          if (selectedRowIndices.at(-1) !== idx) selectedRowIndices.push(idx);
        }
      }
      for (let r = 0; r < selectedRowIndices.length && columns.length < maxColumns; r += 1) {
        const row = observedRows[selectedRowIndices[r]!]!;
        const remainingRows = selectedRowIndices.length - r;
        const remainingBudget = maxColumns - columns.length;
        const take = Math.min(row.length, Math.max(1, Math.ceil(remainingBudget / remainingRows)));
        if (take >= row.length) {
          for (const col of row) {
            if (columns.length >= maxColumns) break;
            columns.push(col);
          }
        } else if (take === 1) {
          columns.push(row[0]!);
        } else {
          let lastIdx = -1;
          for (let j = 0; j < take && columns.length < maxColumns; j += 1) {
            const idx = Math.round((j * (row.length - 1)) / (take - 1));
            if (idx === lastIdx) continue;
            lastIdx = idx;
            columns.push(row[idx]!);
          }
        }
      }
    }
  } else if (totalObservedCandidates > 0 || skippedUnobservedColumns > 0) {
    truncated = true;
  }
  if (totalObservedCandidates === 0 && skippedUnobservedColumns > maxColumns) {
    truncated = true;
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
    // The scan below is synchronous (zero awaits), so per-call cell and
    // residency caches cannot observe a concurrent mutation.
    const cellAt = cachedCellReader(runtime.map, dim, { x: origin.x, y: anchorY, z: origin.z });
    const residencyCache = new Map<string, boolean>();
    const read = neighborRead(runtime, cellAt);
    const scan = {
      columns: 0,
      cells: 0,
      knownBlocked: 0,
      unknown: columns.length === 0 ? skippedUnobservedColumns : 0,
      stale: 0,
      unsupported: 0,
      notResident: 0,
    };
    const residentColumn = (x: number, z: number): boolean => {
      for (const key of columnSections(dim, x, z, anchorY)) {
        const id = sectionId(key);
        let ok = residencyCache.get(id);
        if (ok === undefined) {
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
          ok =
            residency !== "not_resident" &&
            residency !== "loading" &&
            residency !== "load_failed";
          residencyCache.set(id, ok);
        }
        if (!ok) return false;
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
        const supportView = cellAt(column.x, y - 1, column.z);
        const feetView = cellAt(column.x, y, column.z);
        const headView = cellAt(column.x, y + 1, column.z);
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
        const supportHazard = cellLandHazard(supportView);
        if (cellLandHazard(feetView) !== null || cellLandHazard(headView) !== null ||
            supportHazard?.kind === "hazard" || supportHazard?.kind === "lava") {
          scan.knownBlocked += 1;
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
          const feetNeighbor = cellAt(column.x + dx, y, column.z + dz);
          const headNeighbor = cellAt(column.x + dx, y + 1, column.z + dz);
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
    y: Math.floor(point.y + 0.15),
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

