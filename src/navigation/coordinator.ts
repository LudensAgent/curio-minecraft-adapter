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
 * Local block edits require explicit caller authorization. The coordinator
 * preserves the delegated destination or bearing and reports measured progress.
 */

import type {
  MinecraftActionPort,
  MinecraftActionResult,
  MinecraftWaypointProgress,
} from "../actions/types.ts";
import { REPLACEABLE_BLOCKS } from "../actions/targets.ts";
import { AIR_BLOCKS, FLUID_BLOCKS, NON_SUPPORT_BLOCKS, heldItemOf, inventoryCounts, inventorySlotOf, stringValue, vehicleOf } from "../capabilities/observe.ts";
import { describeNetherPortalOpening } from "../capabilities/portal.ts";
import {
  corridorBucketCoords,
  corridorBucketKey,
  type CollisionShape,
} from "@ludensagent/minecraft-3d-memory";
import { MAX_BLOCK_READS } from "../perception/blocks.ts";
import {
  standingTargetSnapshotOptions,
  type MinecraftBlockPosition,
  type MinecraftObservationSnapshot,
} from "../perception/snapshot.ts";
import { createHostileApproachWatch, validateStopOnHostileDistance, type HostileApproachWatch } from "../perception/hostile-watch.ts";
import { blockStateOfSample } from "../spatial/ingest.ts";
import { createCorridorEntryConnectivityChecker } from "../spatial/corridor-connectivity.ts";
import type { MinecraftSpatialMemory } from "../spatial/memory.ts";
import type {
  MinecraftCorridorRelayPlan,
  MinecraftRouteBoundary,
  MinecraftRouteFrontierResult,
  MinecraftRouteSearchResult,
  MinecraftRouteSectionKey,
  MinecraftRouteTransition,
  MinecraftRouteTransitionAvoidance,
  MinecraftRouteTransitionVerdict,
} from "../spatial/navigation-types.ts";
import {
  DEFAULT_NAVIGATION_LIMITS,
  EMPTY_NAVIGATION_USAGE,
  addNavigationUsage,
  budgetReport,
  exhaustedSearchField,
  extendNavigationLimits,
  resolveNavigationLimits,
} from "./budget.ts";
import {
  COMPASS_BEARINGS,
  FEET_CELL_SURFACE_TOLERANCE,
  MAX_JUMP_DISTANCE,
  MAX_WALK_STEP_HEIGHT,
  MAX_WALK_SURFACE_DELTA,
  MIN_SUBCELL_CENTERING_STEP,
  needsCellSurfaceMatch,
  TARGET_SURFACE_Y_RANGE,
  arrivalDistance,
  cellTargetStance,
  compassOfDelta,
  copyVec,
  distance3d,
  feetCellY,
  horizontalDistance,
  isFiniteVec3,
  landingReached,
  project,
  round2,
  vec,
  yawToward,
} from "./coordinates.ts";
import {
  boundaryObservationCells,
  boundaryObservationKey,
  selectBoundaryForObservation,
} from "./boundary-evidence.ts";
import {
  MAX_SAFE_DROP_EDIT_DEPTH,
  THIN_BARRIER_MAX_DEPTH,
  attemptAuthorizedLocalEdit,
  findLocalPillarReconnect,
  isProtectedEditBlock,
  isReplaceableFloorHazardBlock,
  isWalkableStepDownBridgeCell,
  localEditCellKey,
  localEditProbeCells,
  normalizeNavigationEditAuthorization,
  probeThinBarrierAhead,
  rankLocalEditCandidates,
  type LocalEditCandidateDescriptor,
  type LocalEditGate,
  type NormalizedNavigationEditAuthorization,
} from "./edit-assist.ts";
import {
  nextPreviousStepDy,
  recordDescentStep,
  shouldClearDescentTrail,
  type DescentTrailEntry,
} from "./descent-trail.ts";
import { findVisibleEntity, isInFluid, measureOf } from "./observation.ts";
import {
  CLIMBABLE_BLOCK_NAMES,
  createMinecraftNavigationRules,
  minecraftCollisionShapeProvider,
  protrudingSupportFacesOf,
} from "./rules.ts";
import {
  isSubCellCenteringDrop,
  isSubCellCenteringWalk,
  isWalkWaypointDistance,
  planSegment,
  planWalkWindow,
  segmentUnsupportedReason,
  transitionDelta,
  walkVerificationEndpoints,
  type SegmentPlan,
} from "./segment.ts";
import type {
  MinecraftCompassDirection,
  MinecraftExploreRequest,
  MinecraftExploreResult,
  MinecraftExploreStatus,
  MinecraftNavigation,
  MinecraftNavigationBlockerKind,
  MinecraftNavigationBody,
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
  MinecraftNavigationNearbyEntry,
  MinecraftNavigationProgressUpdate,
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
const MAX_WALK_WINDOW_CELLS = 8;
const MIN_WALK_WAYPOINT_STEP = 0.05;
/**
 * Explore completion accepts stances within 0.5m of the requested distance, and
 * corridor/plan caps permit up to +0.5m overshoot. Final-leg search places the
 * target at `distance + (radius - 0.5)` (cardinal: +0.25 with radius 0.75;
 * diagonal: +0.5 with radius 1.0 to cover diagonal cell-center lateral offset)
 * so every accepted goal stance satisfies `along >= distance - 0.5` and no cell
 * in `[distance - 0.75, distance - 0.5)` can falsely satisfy A* without
 * satisfying measured explore completion.
 */
const EXPLORE_DISTANCE_TOLERANCE = 0.5;
const EXPLORE_INTERMEDIATE_ARRIVAL_RADIUS = 0.75;
const EXPLORE_FINAL_CARDINAL_OFFSET = 0.25;
const EXPLORE_FINAL_CARDINAL_RADIUS = 0.75;
const EXPLORE_FINAL_DIAGONAL_OFFSET = 0.5;
const EXPLORE_FINAL_DIAGONAL_RADIUS = 1.0;
const EXPLORE_FRONTIER_ARRIVAL_RADIUS = 0.45;
/** Local exact-feet alignment band and its bounded retry count. */
const EXACT_ALIGNMENT_MIN_DISTANCE = 0.05;
const EXACT_ALIGNMENT_RADIUS = 1.0;
const EXACT_ALIGNMENT_VERTICAL = 0.05;
const MAX_EXACT_ALIGNMENT_ATTEMPTS = 2;
const MAX_RETAINED_DELEGATIONS = 16;
const MAX_FAILED_TRANSITIONS = 64;
const MAX_EXECUTION_REPLANS = 2;
/** A retained waypoint may be re-anchored from a measured stance this close. */
const ROUTE_REANCHOR_HORIZONTAL = 0.75;
const ROUTE_REANCHOR_VERTICAL = 0.55;
/**
 * A unit step's checkpoint is the cell cross-section halfway along it. The
 * cursor advances when the measured stance enters the next cell, not when it
 * reaches the waypoint centre.
 */
const CHECKPOINT_CROSS_SECTION = 0.5;
/** A measured stance this far off the planned line does not advance a cursor. */
const CHECKPOINT_LATERAL_LIMIT = 0.6;
const DEFAULT_TRAVEL_MODES: readonly MinecraftNavigationMode[] = Object.freeze([
  "walk",
  "step",
  "drop",
  "jump",
  "ladder",
]);
const SUPPORTED_MODES = new Set<MinecraftNavigationMode>([
  "walk",
  "step",
  "drop",
  "jump",
  "ladder",
]);
const DEFAULT_REACH_RADIUS = 3.2;
const FEET_CELL_ALIGNMENT_RADIUS = 0.5;
const PLAYER_EYE_HEIGHT = 1.62;
const LANDING_POLL_MS = 100;
const MAX_LANDING_WAIT_MS = 1_500;
const MAX_STOP_DETAIL_CHARS = 220;
const EXPLORE_DESCENT_HINT =
  "(pass descend=true without maxDescent for unrestricted descent, or pass a higher maxDescent alone in a new delegation)";
const DIG_AUTHORIZATION_HINT =
  'editAuthorization not supplied (pass editAuthorization: { dig: true, maxEdits: 4, tool: { item: "<pickaxe>" } } to authorize clearing blocking cells)';
const BRIDGE_AUTHORIZATION_HINT =
  'editAuthorization not supplied (pass editAuthorization: { place: true, bridgeItems: ["cobblestone"], maxEdits: 4 } to authorize bridging gaps)';
const WATER_BARRIER_DETAIL =
  /\b(?:route enters water|body is in water|refused to mine fluid|water_barrier|open_water_ahead|is water\b|water gap)\b/i;
const WATER_CROSSING_FACT_HINT =
  "water barrier ahead (foot local water bridging is capped at <=8 cells; swimming or vehicle.place/mount/drive can cross open water)";
const MISSING_SUPPORT_DETAIL = /missing support|no support within the requested step\/drop range/i;
const CLIFF_DROP_DEPTH = 4;
const FRONTIER_RELAY_RADIUS = 32;
const WALL_OPENING_PROBE_STEPS = 6;
const WALL_OPENING_MIN_STEPS = 2;
const WALL_OPENING_VERTICAL_MAX = 6;
const WALL_OPENING_CARDINALS = [
  ["N", 0, -1],
  ["E", 1, 0],
  ["S", 0, 1],
  ["W", -1, 0],
] as const;
const INVALID_STANDING_TARGET = /\bTARGET_(?:OCCUPIED|NO_SUPPORT|HEADROOM_BLOCKED):/;
/**
 * A standing-target capture admits 175 sample cells; split larger volumes so
 * a radius up to 4 can be proven fully observed before A* is allowed to run.
 */
const STANDING_TARGET_CAPTURE_CHUNK = 160;
/** Largest near-arrival radius that can be fully proven unstandable. */
const MAX_PROVEN_NEAR_RADIUS = 4;
/** Extra distance an unobserved boundary must keep beyond a local wall. */
const LOCAL_WALL_EVIDENCE_MARGIN = 2;
const NON_EDITABLE_BLOCKER_DETAIL =
  /route enters (?:[a-z0-9_]+ hazard|water)|no standable support beneath start position|reachable: hazard\b|stop=(?:hazard|edge)\b/i;
const BLOCKER_BLOCK_NAME = /(?:collision with|is occupied by|is blocked by)\s+([a-z0-9_:.]+)/i;
const SOLID_OBSTRUCTION = /\bcollision\b|\b(?:obstructed|occupied|blocked) by\b|\b(?:wall|fence)\b|TARGET_FEET_WALL_OVERLAP|\bclosed (?:door|gate)\b/i;
const DOOR_OR_GATE = /_(?:door|fence_gate)$/;
/** Door, fence gate or trapdoor cells mark a corridor doorway bucket. */
const DOORWAY_BLOCK = /_(?:door|fence_gate|trapdoor)$/;
/**
 * Ultra-long horizontal/vertical thresholds where proactive corridor relays run
 * before direct voxel A*. Within 96m horizontal / 64m vertical, direct voxel A*
 * runs first on resident spatial memory to find exact shortest paths without
 * coarse 2x2x2 bucket through-wall shortcuts; corridor relays remain available
 * as a reactive fallback whenever direct A* cannot finish.
 */
const CORRIDOR_RELAY_HORIZONTAL_TRIGGER = 96;
/** Vertical delta threshold for proactive corridor/shaft relays. */
const SHAFT_RELAY_VERTICAL_TRIGGER = 64;
/** Maximum step-count multiplier tolerated on a single corridor relay hop. */
const CORRIDOR_RELAY_DETOUR_MULTIPLIER = 3.5;
const CORRIDOR_RELAY_DETOUR_MIN_STEPS = 20;
/** Brief ground settle pause before retrying a drifted walk window. */
const STALE_WALK_SETTLE_MS = 150;
/** Maximum sections pre-warmed around a corridor relay plan so waypoint validation reads real voxels. */
const MAX_CORRIDOR_PREWARM_SECTIONS = 24;
/** Vertical drop height (blocks) considered an irreversible one-way drop without climb/place. */
const ONE_WAY_DROP_THRESHOLD = 1.75;
/** Maximum horizontal distance eligible for a bounded local-box A* pass. */
const LOCAL_BOX_MAX_HORIZONTAL = 48;
/** Maximum vertical span eligible for a bounded local-box A* pass (covers deep shafts). */
const LOCAL_BOX_MAX_VERTICAL = 64;
/** Maximum distance to the active target where a BUDGET_EXHAUSTED stop may still trigger a local edit. */
const MAX_BUDGET_EXHAUSTED_EDIT_DISTANCE = 6;
/** Maximum alternative corridor replans after consecutive unreachable relays. */
const MAX_CORRIDOR_BLOCKED_REPLANS = 2;
/** Maximum sub-cell centering attempts per integer cell within one delegation run. */
const MAX_CELL_CENTERING_ATTEMPTS = 2;
/** Per-search wall-time budgets (always capped by remaining delegation schedule). */
const SEARCH_TIME_BASE_MS = 2_500;
const SEARCH_TIME_VERTICAL_MS = 5_500;
const SEARCH_TIME_LONG_MS = 7_500;
const SEARCH_TIME_DESCENT_RETRY_MS = 2_000;
/** Bounded per-hop node cap for intermediate corridor relays to avoid stalling on blocked hops. */
const CORRIDOR_RELAY_MIN_NODES_CAP = 3_072;
const CORRIDOR_RELAY_MAX_NODES_CAP = 8_192;
const CORRIDOR_RELAY_NODES_PER_METER = 384;

function protectedBlockerName(detail: string): string | null {
  const match = BLOCKER_BLOCK_NAME.exec(detail);
  if (match === null) return null;
  const block = match[1]!;
  return isProtectedEditBlock(block) ? block : null;
}

function protectedBlockHint(block: string): string {
  return `${block} is a protected structure/utility block that navigation editAuthorization will not auto-dig (route around it or use an existing doorway/opening)`;
}

function withProtectedOrMissingEditHint(
  detail: string,
  editAuthorized: boolean,
  cliff?: string,
  doorway?: string,
  entryFact?: string
): string {
  if (doorway !== undefined || entryFact !== undefined) detail = withoutEditAuthorizationHint(detail);
  if (NON_EDITABLE_BLOCKER_DETAIL.test(detail)) return detail;
  if (WATER_BARRIER_DETAIL.test(detail)) {
    return detail.includes("open_water_ahead:") || detail.includes("vehicle.place")
      ? detail
      : withLeadingStopNote(detail, WATER_CROSSING_FACT_HINT);
  }
  const missing = MISSING_SUPPORT_DETAIL.test(detail);
  if (missing && cliff !== undefined) return withLeadingStopNote(detail, cliff);
  const protectedBlock = missing ? null : protectedBlockerName(detail);
  if (protectedBlock !== null) {
    const hint = protectedBlockHint(protectedBlock);
    const doorHelp = doorway === undefined && entryFact === undefined && DOOR_OR_GATE.test(protectedBlock)
      ? protectedBlock.endsWith("iron_door")
        ? " (closed iron_door blocks walking; requires redstone power to open, or route around)"
        : " (closed door/gate blocks walking; interact to open it or route around)"
      : "";
    return detail.includes(hint) ? detail : `${detail}${doorHelp}; ${hint}`;
  }
  // A known doorway, shaft or corridor entry is an existing opening fact.
  // Never pair it with a mechanical "pass dig: true" suggestion.
  return editAuthorized || doorway !== undefined || entryFact !== undefined
    ? detail
    : withLeadingStopNote(detail, missing ? BRIDGE_AUTHORIZATION_HINT : DIG_AUTHORIZATION_HINT);
}

function isHighSignalEditDiagnostic(diagnostic: string): boolean {
  return (
    diagnostic.startsWith("refused to mine ") ||
    diagnostic.startsWith("authorized ") ||
    diagnostic.startsWith("2-block vertical step ") ||
    diagnostic.startsWith("clearing ") ||
    diagnostic.startsWith("bridging ") ||
    diagnostic.startsWith("no authorized bridgeItems ") ||
    diagnostic.includes("is outside edit reach") ||
    diagnostic.startsWith("solid_terrain_ahead:") ||
    diagnostic.startsWith("open_water_ahead:") ||
    diagnostic.startsWith("water_or_gap_exceeds_edit_budget:") ||
    diagnostic.startsWith("open_passage_overhead:") ||
    diagnostic.startsWith("descent_tread_protection:") ||
    diagnostic.startsWith("unrecoverable_drop_in_solid_terrain:") ||
    diagnostic.startsWith("self_support_protection:")
  );
}

/** Caller-recoverable tool omission refusal (not a blocked corridor geometry). */
function isCallerToolRefusalDiagnostic(diagnostic: string | null): boolean {
  return (
    diagnostic !== null &&
    diagnostic.startsWith("refused to mine ") &&
    diagnostic.includes("pass editAuthorization.tool:")
  );
}

/** Concrete per-boundary refusal that takes precedence over heuristic terrain probes. */
function isSpecificEditRefusalDiagnostic(diagnostic: string | null): boolean {
  return (
    diagnostic !== null &&
    (diagnostic.startsWith("refused to mine ") ||
      diagnostic.startsWith("2-block vertical step ") ||
      diagnostic.startsWith("no authorized bridgeItems ") ||
      diagnostic.startsWith("descent_tread_protection:") ||
      diagnostic.startsWith("self_support_protection:"))
  );
}

function truncateDetail(detail: string): string {
  return detail.length <= MAX_STOP_DETAIL_CHARS
    ? detail
    : `${detail.slice(0, MAX_STOP_DETAIL_CHARS - 3)}...`;
}

function appendStopDetail(state: RunState, detail: string): void {
  const existing = state.lastStopDetail;
  if (existing === null || existing.length === 0) {
    state.lastStopDetail = truncateDetail(detail);
    return;
  }
  if (existing.includes(detail)) return;
  state.lastStopDetail = truncateDetail(`${existing}; ${detail}`);
}

function withoutEditAuthorizationHint(detail: string): string {
  const hints = [DIG_AUTHORIZATION_HINT, BRIDGE_AUTHORIZATION_HINT];
  let cleaned = detail;
  for (const existing of hints) {
    cleaned = cleaned.replace(`; ${existing}`, "").replace(`${existing}; `, "").replace(existing, "");
  }
  // Strip any partially truncated trailing authorization hint before prepending the full hint.
  const suffixStart = cleaned.lastIndexOf(";");
  if (
    cleaned.endsWith("...") &&
    suffixStart >= 0 &&
    hints.some(existing => `; ${existing}`.startsWith(cleaned.slice(suffixStart, -3)))
  ) {
    cleaned = cleaned.slice(0, suffixStart);
  }
  return cleaned;
}

function withLeadingStopNote(detail: string, message: string): string {
  const cleaned = withoutEditAuthorizationHint(detail);
  if (cleaned.startsWith("; detail=")) {
    const body = cleaned.slice("; detail=".length).trim();
    return body.length > 0 ? `; detail=${message}; ${body}` : `; detail=${message}`;
  }
  return cleaned.length > 0 ? `${message}; ${cleaned}` : `; ${message}`;
}

function formatCell(cell: MinecraftNavigationVec3): string {
  return `(${Math.floor(cell.x)},${Math.floor(cell.y)},${Math.floor(cell.z)})`;
}

function formatStep({ from, to, reason }: MinecraftRouteBoundary): string {
  const stance = SOLID_OBSTRUCTION.test(reason)
    ? ({ x, y, z }: MinecraftNavigationVec3) => `(${Math.floor(x)},${Number(y.toFixed(4))},${Math.floor(z)})`
    : formatCell;
  return `(${stance(from)}->${stance(to)})`;
}

function footprintMemoryOf(spatial: MinecraftNavigationDependencies["spatial"] | MinecraftSpatialMemory) {
  return "readVisitedSpatialCells" in spatial && typeof spatial.readVisitedSpatialCells === "function" ? spatial : undefined;
}

async function rememberedBlockReader(spatial: MinecraftSpatialMemory, dim: string) {
  const { readSpatialVisionCell } = await import("../spatial/memory.ts");
  return (cell: MinecraftNavigationVec3) => {
    const fact = readSpatialVisionCell(spatial, dim, cell);
    return fact.observed ? fact.state.name : null;
  };
}

async function nearbyFrontierRelay(
  spatial: MinecraftSpatialMemory,
  dimension: string,
  intent: FrozenExploreIntent,
  feet: MinecraftNavigationVec3,
) {
  const from = vec(Math.floor(feet.x) + 0.5, feet.y, Math.floor(feet.z) + 0.5);
  const candidates = spatial.readVisitedSpatialCells(dimension).flatMap(([x, y, z]) => {
    const center = vec(x + 0.5, y, z + 0.5);
    const distance = distance3d(from, center);
    const { along, lateral } = project(from, intent.bearing, center);
    if (distance > FRONTIER_RELAY_RADIUS || along < 0 || (along === 0 && lateral === 0) ||
        (intent.maxAscent !== null && y - intent.origin.y > intent.maxAscent) ||
        (intent.maxDescent !== null && intent.origin.y - y > intent.maxDescent)) return [];
    return [{ cell: { x, y, z }, along, lateral, distance }];
  }).sort((a, b) => b.along - a.along || a.distance - b.distance);
  if (candidates.length === 0) return undefined;

  // Flank and dead-end evidence come from resident map cells; unobserved cells
  // (`null`) are never treated as solid blockers.
  const read = await rememberedBlockReader(spatial, dimension);
  const dx = Math.sign(intent.bearing.x);
  const dz = Math.sign(intent.bearing.z);
  const isObservedSolid = (pos: MinecraftNavigationVec3): boolean => {
    const name = read(pos);
    return name !== null && !AIR_BLOCKS.has(name) && !FLUID_BLOCKS.has(name);
  };
  const isObservedDeadEndAhead = (cell: MinecraftBlockPosition): boolean => {
    if (dx === 0 && dz === 0) return false;
    if (dx !== 0 && dz !== 0) {
      return (
        isObservedSolid({ x: cell.x + dx, y: cell.y, z: cell.z }) &&
        isObservedSolid({ x: cell.x, y: cell.y, z: cell.z + dz }) &&
        isObservedSolid({ x: cell.x + dx, y: cell.y, z: cell.z + dz })
      );
    }
    return (
      isObservedSolid({ x: cell.x + dx, y: cell.y, z: cell.z + dz }) &&
      isObservedSolid({ x: cell.x + dx, y: cell.y + 1, z: cell.z + dz })
    );
  };
  const forward = candidates.find(
    ({ along, lateral, cell }) => along >= lateral && !isObservedDeadEndAhead(cell)
  );
  if (forward !== undefined) return forward.cell;

  return candidates.find(({ cell }) => {
    const stance = read(cell);
    return stance !== null && AIR_BLOCKS.has(stance) && read({ x: cell.x + dx, y: cell.y, z: cell.z + dz }) === null;
  })?.cell;
}

function stanceCellKey({ x, y, z }: MinecraftNavigationVec3): string {
  return `${Math.floor(x)},${feetCellY(y)},${Math.floor(z)}`;
}

function missingSupportNote(boundary: MinecraftRouteBoundary): string {
  if (boundary.status !== "BLOCKED") return "";
  const missing = boundary.supportColumn !== undefined ||
    /missing_support|column_no_support|no (?:observed )?(?:support|standable (?:surface|face))/.test(boundary.reason);
  if (!missing) return "";
  const floorY = Math.ceil(boundary.to.y) - 1;
  const { from, to, evidenceCells } = boundary;
  const inDestination = (cell: MinecraftNavigationVec3) =>
    cell.x === Math.floor(to.x) && cell.z === Math.floor(to.z) &&
    cell.y >= floorY && cell.y <= Math.floor(to.y);
  if (boundary.supportColumn === undefined && evidenceCells !== undefined && evidenceCells.length > 0 &&
      !evidenceCells.some(inDestination) && evidenceCells.every(cell =>
        cell.y >= Math.ceil(from.y) - 1 && cell.y <= Math.floor(from.y) &&
        cell.x >= Math.floor(from.x - 0.3) && cell.x <= Math.floor(from.x + 0.3) &&
        cell.z >= Math.floor(from.z - 0.3) && cell.z <= Math.floor(from.z + 0.3))) {
    return "; no standable support beneath start position " + formatCell(evidenceCells[0]!);
  }
  const cell = evidenceCells?.find(point => inDestination(point) && point.y === floorY) ?? { ...to, y: floorY };
  return `; missing support at ${formatCell(cell)}`;
}

function selectBlockedBoundary(
  search: MinecraftRouteSearchResult,
  feet: MinecraftNavigationVec3
): MinecraftRouteBoundary | undefined {
  const blocked = search.boundaries.filter(
    (boundary) => boundary.status === "BLOCKED"
  );
  if (blocked.length === 0) return undefined;
  const endpoint = search.prefix?.endpoint ?? feet;
  const ex = Math.floor(endpoint.x);
  const ey = Math.floor(endpoint.y);
  const ez = Math.floor(endpoint.z);
  const atEndpoint = blocked.filter(
    (boundary) =>
      Math.floor(boundary.from.x) === ex &&
      Math.floor(boundary.from.y) === ey &&
      Math.floor(boundary.from.z) === ez
  );
  const candidates = atEndpoint.length > 0 ? atEndpoint : blocked;
  const tx = Math.floor(search.target.x);
  const ty = Math.floor(search.target.y);
  const tz = Math.floor(search.target.z);
  const score = (boundary: MinecraftRouteBoundary): number => {
    const fx = Math.floor(boundary.from.x);
    const fy = Math.floor(boundary.from.y);
    const fz = Math.floor(boundary.from.z);
    const bx = Math.floor(boundary.to.x);
    const by = Math.floor(boundary.to.y);
    const bz = Math.floor(boundary.to.z);
    const base =
      Math.abs(bx - tx) + Math.abs(bz - tz) + Math.abs(by - ty) * 2;
    const dy = by - fy;
    const wantUp = ty > fy;
    let verticalBias = 0;
    if (wantUp) {
      if (dy > 0) verticalBias = -1;
      else if (dy < 0) verticalBias = 4;
    } else if (ty === fy && dy < 0) {
      verticalBias = 2;
    }
    if (Math.abs(dy) > 1) {
      verticalBias += 40 + Math.abs(dy) * 4;
    }
    const horizontalBias =
      fx === bx && fz === bz ? 0.5 : 0;
    return base + verticalBias + horizontalBias;
  };
  return [...candidates].sort((a, b) => score(a) - score(b))[0];
}

function prefixRemainingDistance(
  prefix: NonNullable<MinecraftRouteSearchResult["prefix"]>,
  target: MinecraftNavigationVec3
): number {
  return Math.max(prefix.distanceToTarget, distance3d(prefix.endpoint, target));
}

function travelPrefixRelief(
  feet: MinecraftNavigationVec3,
  target: MinecraftNavigationVec3,
  endpoint: MinecraftNavigationVec3,
  remaining: number,
  allowDeepRelay = false
): number {
  const progress = distance3d(feet, target) - remaining;
  const horizontalProgress = horizontalDistance(feet, target) - horizontalDistance(endpoint, target);
  if (allowDeepRelay && progress >= 12 && horizontalProgress >= 12) {
    return Math.min(24, Math.max(12, progress * 0.5));
  }
  if (allowDeepRelay && target.y < feet.y - 12 && progress >= 10) {
    return Math.min(12, Math.max(6, progress * 0.5));
  }
  return progress > 1 && horizontalProgress > 2
    ? Math.min(10, Math.max(4.5, progress * 0.25))
    : 0;
}

/**
 * Maximum remaining 3D distance for which a closed-cavity `NO_PATH_IN_MEMORY`
 * partial prefix (confirmed `BLOCKED`/`UNSUPPORTED` boundaries, no unobserved
 * frontier) may still advance without `arrival.allowFrontier: true` (e.g.,
 * stepping up to a nearby thin barrier for authorized local editing). Larger
 * remaining gaps prove the cavity is a dead end behind solid terrain; marching
 * deeper into it wanders into cul-de-sacs instead of stopping cleanly.
 */
const MAX_NO_PATH_PREFIX_REMAINING_DISTANCE = 6;
/** Recent trace window inspected by the stalled route-oscillation detector. */
const OSCILLATION_TRACE_WINDOW = 32;

function travelSearchTransitions(
  search: MinecraftRouteSearchResult,
  feet: MinecraftNavigationVec3,
  target: MinecraftNavigationVec3,
  diagnostics: string[],
  allowFrontier = false,
  allowBlockedPrefixApproach = false,
  options?: {
    readonly readBlocks?: MinecraftNavigationBody["readBlocks"];
    readonly finalTarget?: MinecraftNavigationVec3;
  }
): readonly MinecraftRouteTransition[] {
  const startDist = distance3d(feet, target);
  if (search.status === "FOUND") {
    // Reject excessive labyrinth detours on a single intermediate corridor relay hop:
    // a 3-block bucket hop that takes 60+ steps proves the coarse corridor edge crosses
    // a solid wall and must be cooled/cleared instead of marched through.
    if (
      options?.finalTarget !== undefined &&
      search.transitions.length >
        Math.max(CORRIDOR_RELAY_DETOUR_MIN_STEPS, Math.ceil(startDist * CORRIDOR_RELAY_DETOUR_MULTIPLIER))
    ) {
      diagnostics.push(
        `skipped excessive ${search.transitions.length}-step detour toward corridor relay ${formatCell(target)} (hopDist=${round2(startDist)}m)`
      );
      return [];
    }
    return search.transitions;
  }
  const prefix = search.prefix;
  if (prefix === null || search.status === "CANCELLED" || search.status === "INVALIDATED") return [];
  const remaining = prefixRemainingDistance(prefix, target);
  if (
    options?.finalTarget !== undefined &&
    (search.status === "NO_PATH_IN_MEMORY" ||
      search.status === "INSUFFICIENT_EVIDENCE" ||
      search.status === "BUDGET_EXHAUSTED")
  ) {
    if (
      distance3d(prefix.endpoint, options.finalTarget) >
      distance3d(feet, options.finalTarget) + 0.5
    ) {
      diagnostics.push(
        `skipped regressive partial prefix toward unreachable relay ${formatCell(target)} (endpoint ${formatCell(prefix.endpoint)} moves away from final target ${formatCell(options.finalTarget)})`
      );
      return [];
    }
    if (
      remaining > 3 &&
      prefix.transitions.length > Math.max(24, Math.ceil(startDist * 4))
    ) {
      diagnostics.push(
        `skipped excessive ${prefix.transitions.length}-step unverified partial prefix toward unreachable relay ${formatCell(target)} (startDist=${round2(startDist)}m, remaining=${round2(remaining)}m)`
      );
      return [];
    }
  }
  const relief = !prefix.atStart && prefix.transitions.length > 0
    ? travelPrefixRelief(
        feet,
        target,
        prefix.endpoint,
        remaining,
        search.status === "BUDGET_EXHAUSTED"
      )
    : 0;
  const maxY = Math.max(feet.y, target.y);
  const maxAllowedY = maxY + Math.max(relief, 1.5);
  const descendingDip = target.y < feet.y - 2 &&
    remaining < startDist - 2;
  const minAllowedY = Math.min(feet.y, target.y) - Math.max(relief, descendingDip ? 4.5 : 0.5);
  const guardUnverifiedOneWayDrops = (
    transitions: readonly MinecraftRouteTransition[]
  ): readonly MinecraftRouteTransition[] => {
    if (allowFrontier || transitions.length === 0) return transitions;
    const dropIndex = transitions.findIndex(
      (step) => step.from.y - step.to.y >= ONE_WAY_DROP_THRESHOLD
    );
    if (dropIndex === -1) return transitions;
    const step = transitions[dropIndex]!;
    if (dropIndex === 0) {
      diagnostics.push(
        `skipped unverified partial prefix starting with irreversible one-way drop (${round2(step.from.y)}->${round2(step.to.y)})`
      );
      return [];
    }
    diagnostics.push(
      `truncated unverified partial prefix before irreversible one-way drop (${round2(step.from.y)}->${round2(step.to.y)})`
    );
    return transitions.slice(0, dropIndex);
  };
  if (prefix.endpoint.y > maxAllowedY) {
    for (let i = prefix.transitions.length - 1; i >= 0; i -= 1) {
      const stepEnd = prefix.transitions[i]!.to;
      if (stepEnd.y <= maxAllowedY && stepEnd.y >= minAllowedY && distance3d(stepEnd, target) < startDist - 1) {
        diagnostics.push(
          `truncated upward partial prefix from y=${round2(prefix.endpoint.y)} to y=${round2(stepEnd.y)} (maxAllowedY=${round2(maxAllowedY)})`
        );
        return guardUnverifiedOneWayDrops(prefix.transitions.slice(0, i + 1));
      }
    }
    diagnostics.push(
      `skipped upward partial prefix to y=${round2(prefix.endpoint.y)} above max(current,target) y=${round2(maxY)}`
    );
    return [];
  }
  if (prefix.endpoint.y < minAllowedY) {
    for (let i = prefix.transitions.length - 1; i >= 0; i -= 1) {
      const stepEnd = prefix.transitions[i]!.to;
      if (stepEnd.y >= minAllowedY && stepEnd.y <= maxAllowedY && distance3d(stepEnd, target) < startDist - 1) {
        diagnostics.push(
          `truncated downward partial prefix from y=${round2(prefix.endpoint.y)} to y=${round2(stepEnd.y)} (minAllowedY=${round2(minAllowedY)})`
        );
        return guardUnverifiedOneWayDrops(prefix.transitions.slice(0, i + 1));
      }
    }
    const reasonDetail =
      target.y >= feet.y - 0.05
        ? `while target y=${round2(target.y)} >= current y=${round2(feet.y)}`
        : `below target y=${round2(target.y)} (current y=${round2(feet.y)})`;
    diagnostics.push(
      `skipped downward partial prefix to y=${round2(prefix.endpoint.y)} ${reasonDetail}`
    );
    return [];
  }
  const closedBlockedCavity =
    search.status === "NO_PATH_IN_MEMORY" &&
    search.boundaries.length > 0 &&
    search.boundaries.every((b) => b.status === "BLOCKED" || b.status === "UNSUPPORTED");
  if (closedBlockedCavity && !allowFrontier) {
    if (remaining > startDist + 0.5) {
      diagnostics.push(
        `skipped regressive dead-end NO_PATH_IN_MEMORY prefix leaving ${round2(remaining)}m remaining (start=${round2(startDist)}m)`
      );
      return [];
    }
    if (remaining > MAX_NO_PATH_PREFIX_REMAINING_DISTANCE) {
      if (!allowBlockedPrefixApproach) {
        diagnostics.push(
          `skipped dead-end NO_PATH_IN_MEMORY prefix leaving ${round2(remaining)}m remaining`
        );
        return [];
      }
      if (typeof options?.readBlocks === "function") {
        const endpointCell = {
          x: Math.floor(prefix.endpoint.x),
          y: Math.floor(prefix.endpoint.y),
          z: Math.floor(prefix.endpoint.z),
        };
        const ux = Math.sign(Math.floor(target.x) - endpointCell.x);
        const uy = Math.sign(Math.floor(target.y) - endpointCell.y);
        const uz = Math.sign(Math.floor(target.z) - endpointCell.z);
        if (ux !== 0 || uz !== 0) {
          const horizontalProbe = probeThinBarrierAhead({
            readBlocks: options.readBlocks,
            feet: prefix.endpoint,
            to: {
              x: prefix.endpoint.x + ux,
              y: prefix.endpoint.y,
              z: prefix.endpoint.z + uz,
            },
            target,
            digCount: 2,
            landingFeetSolid: true,
          });
          const slopedBlocked =
            uy === 0 ||
            probeThinBarrierAhead({
              readBlocks: options.readBlocks,
              feet: prefix.endpoint,
              to: {
                x: prefix.endpoint.x + ux,
                y: prefix.endpoint.y + uy,
                z: prefix.endpoint.z + uz,
              },
              target,
              digCount: 2,
              landingFeetSolid: true,
            }).kind === "solid_terrain_ahead";
          if (horizontalProbe.kind === "solid_terrain_ahead" && slopedBlocked) {
            diagnostics.push(
              `skipped dead-end NO_PATH_IN_MEMORY prefix facing solid_terrain_ahead leaving ${round2(remaining)}m remaining`
            );
            return [];
          }
        }
      }
    }
  }
  return guardUnverifiedOneWayDrops(prefix.transitions);
}

function exploreSearchTransitions(
  search: MinecraftRouteSearchResult,
  intent: FrozenExploreIntent,
  feet: MinecraftNavigationVec3,
  diagnostics: string[],
  readBlocks?: MinecraftNavigationBody["readBlocks"]
): readonly MinecraftRouteTransition[] {
  if (search.status === "FOUND") return search.transitions;
  const prefix = search.prefix;
  if (prefix === null || search.status === "CANCELLED" || search.status === "INVALIDATED") return [];
  const closedBlockedCavity =
    search.status === "NO_PATH_IN_MEMORY" &&
    search.boundaries.length > 0 &&
    search.boundaries.every((b) => b.status === "BLOCKED" || b.status === "UNSUPPORTED");
  if (closedBlockedCavity && prefix.transitions.length > 0) {
    const dy = prefix.endpoint.y - feet.y;
    if (dy < -1.5) {
      const endProj = project(feet, intent.bearing, prefix.endpoint);
      const alongDelta = endProj.along;
      const lateralDelta = endProj.lateral;
      const lateralDeadEnd = lateralDelta >= Math.max(0.5, alongDelta * 0.75);
      const nonDescentSolidDeadEnd =
        search.reason !== "descent_limit" &&
        (intent.editAuthorization === null ||
          (typeof readBlocks === "function" &&
            probeThinBarrierAhead({
              readBlocks,
              feet: prefix.endpoint,
              to: {
                x: prefix.endpoint.x + Math.sign(intent.bearing.x),
                y: prefix.endpoint.y,
                z: prefix.endpoint.z + Math.sign(intent.bearing.z),
              },
              target: {
                x: prefix.endpoint.x + intent.bearing.x * 8,
                y: prefix.endpoint.y,
                z: prefix.endpoint.z + intent.bearing.z * 8,
              },
              digCount: 2,
              landingFeetSolid: true,
            }).kind === "solid_terrain_ahead"));
      if (lateralDeadEnd || nonDescentSolidDeadEnd) {
        diagnostics.push(
          `skipped descending dead-end NO_PATH_IN_MEMORY prefix to ${formatCell(prefix.endpoint)} (dy=${round2(dy)}, along=${round2(alongDelta)}, lateral=${round2(lateralDelta)}, reason=${search.reason})`
        );
        return [];
      }
    }
  }
  return prefix.transitions;
}

function searchStopDetail(
  search: MinecraftRouteSearchResult,
  feet: MinecraftNavigationVec3
): string | null {
  let primary =
    search.status === "UNSUPPORTED"
      ? search.boundaries.find((boundary) => boundary.status === "UNSUPPORTED")
      : search.status === "INSUFFICIENT_EVIDENCE"
        ? (selectBoundaryForObservation(search, feet) ??
          search.boundaries.find(
            (boundary) =>
              boundary.status === "STALE" ||
              boundary.status === "UNKNOWN" ||
              boundary.status === "INCOMPLETE"
          ))
        : search.status === "NO_PATH_IN_MEMORY"
          ? (search.prefix?.knownBlockerAhead ??
            selectBlockedBoundary(search, feet))
          : undefined;
  primary ??= search.boundaries[0];
  if (primary !== undefined) {
    const sampleCell = primary.evidenceCells?.[0];
    const supportNote = missingSupportNote(primary);
    const baseDetail = `${primary.reason}${supportNote}`;
    let cellNote = "";
    if (
      sampleCell !== undefined &&
      (primary.status === "UNKNOWN" ||
        primary.status === "STALE" ||
        primary.status === "INCOMPLETE")
    ) {
      cellNote = ` at ${formatCell(sampleCell)}`;
    } else if (primary.status === "BLOCKED") {
      const uniqueCells: string[] = [];
      for (const cell of primary.evidenceCells ?? []) {
        const label = formatCell(cell);
        if (!uniqueCells.includes(label)) {
          uniqueCells.push(label);
          if (uniqueCells.length >= 2) break;
        }
      }
      const unseenCells = uniqueCells.filter((label) => !baseDetail.includes(label));
      const stepNote = ` ${formatStep(primary)}`;
      cellNote =
        unseenCells.length > 0
          ? ` at ${unseenCells.join(",")}${stepNote}`
          : uniqueCells.length > 0
            ? stepNote
            : ` on step${stepNote}`;
    }
    const modeNote =
      primary.status === "UNSUPPORTED" &&
      primary.reason.includes("outside the requested movement kinds")
        ? " (omit allowedModes to allow walk/step/drop/jump/ladder by default)"
        : "";
    const endpointGap =
      search.status === "INSUFFICIENT_EVIDENCE"
        ? selectBoundaryForObservation(search, feet)
        : undefined;
    const nearbyBlockerNote =
      search.status === "INSUFFICIENT_EVIDENCE" &&
      endpointGap === undefined &&
      primary.status !== "BLOCKED"
        ? (() => {
            const blocked = selectBlockedBoundary(search, feet);
            if (blocked === undefined) return "";
            return `; nearby blocker: ${blocked.reason}${missingSupportNote(blocked)} ${formatStep(blocked)}`;
          })()
        : "";
    return truncateDetail(
      `${primary.status}: ${baseDetail}${cellNote}${modeNote}${nearbyBlockerNote}`
    );
  }
  return search.reason.length > 0 ? truncateDetail(search.reason) : null;
}

function staleBoundaryCells(
  boundary: MinecraftRouteSearchResult["boundaries"][number]
): readonly MinecraftNavigationVec3[] {
  const cells = new Map<string, MinecraftNavigationVec3>();
  const add = (cell: MinecraftNavigationVec3): void => {
    if (cells.size >= 16) return;
    const floored = {
      x: Math.floor(cell.x),
      y: Math.floor(cell.y),
      z: Math.floor(cell.z),
    };
    cells.set(`${floored.x},${floored.y},${floored.z}`, Object.freeze(floored));
  };
  if (boundary.evidenceCells !== undefined && boundary.evidenceCells.length > 0) {
    for (const cell of boundary.evidenceCells) add(cell);
    return Object.freeze([...cells.values()]);
  }
  for (const stance of [boundary.to, boundary.from]) {
    const baseY = Math.floor(stance.y);
    for (const dy of [-1, 0, 1]) {
      add({ x: stance.x, y: baseY + dy, z: stance.z });
    }
  }
  return Object.freeze([...cells.values()]);
}

function budgetStopDetail(
  stopReason: string,
  limits: MinecraftNavigationLimits,
  used: MinecraftNavigationUsage
): string | null {
  const format = (
    label: string,
    spent: number,
    field: keyof MinecraftNavigationLimits
  ): string => {
    const limit = limits[field];
    const defaultLimit = DEFAULT_NAVIGATION_LIMITS[field];
    const note =
      limit < defaultLimit
        ? ` (custom cap below default ${defaultLimit}; omit budget.${field} to use default)`
        : "";
    return `${label}=${spent}/${limit}${note}`;
  };
  switch (stopReason) {
    case "maxWallTimeMs":
      return format("wallTimeMs", used.wallTimeMs, "maxWallTimeMs");
    case "maxDistance":
      return format("distance", round2(used.distance), "maxDistance");
    case "maxSegments":
      return format("segments", used.segments, "maxSegments");
    case "maxActions":
      return format("actions", used.actions, "maxActions");
    case "maxSearchRuns":
      return format("searchRuns", used.searchRuns, "maxSearchRuns");
    case "maxSearchNodes":
      return format("searchNodes", used.searchNodes, "maxSearchNodes");
    case "maxSearchEdges":
      return format("searchEdges", used.searchEdges, "maxSearchEdges");
    case "maxSurfaceReads":
      return format("surfaceReads", used.surfaceReads, "maxSurfaceReads");
    case "maxVerifications":
      return format("verifications", used.verifications, "maxVerifications");
    case "maxFrontierProbes":
      return format("frontierProbes", used.frontierProbes, "maxFrontierProbes");
    case "maxReplans":
      return format("replans", used.replans, "maxReplans");
    default:
      return null;
  }
}

function formatStopDetail(
  status: string,
  stopReason: string,
  state: RunState,
  used: MinecraftNavigationUsage,
  intent: FrozenTravelIntent | FrozenExploreIntent
): string {
  if (
    status === "ARRIVED" ||
    status === "EXPLORED" ||
    status === "CANCELLED" ||
    (status === "STOPPED" && stopReason === "distance_met")
  ) {
    return "";
  }
  const budgetDetail =
    status === "BUDGET_EXHAUSTED" || status === "TIMEOUT"
      ? budgetStopDetail(stopReason, state.limits, used)
      : null;
  const isTravelMaxSearchEdges =
    intent.kind === "travel" &&
    status === "BUDGET_EXHAUSTED" &&
    stopReason === "maxSearchEdges";
  const rawLastStopDetail =
    isTravelMaxSearchEdges &&
    (state.lastStopDetail === "edges" || state.lastStopDetail === "budget_exhausted")
      ? null
      : state.lastStopDetail;
  const hasTargetOrBlockedDetail =
    rawLastStopDetail !== null &&
    /(?:^|;\s*)(?:TARGET_|BLOCKED:)/.test(rawLastStopDetail);
  const verticalOffsetNote = (() => {
    if (!isTravelMaxSearchEdges) return "";
    const feet = state.lastMeasure?.feet;
    if (feet === undefined || feet === null) return "";
    const dy = Math.round(intent.target.position.y - feet.y);
    if (Math.abs(dy) < 6) return "";
    const signedDy = dy > 0 ? `+${dy}` : `${dy}`;
    const metricNote =
      intent.arrival.kind === "near" && intent.arrival.metric === "horizontal"
        ? "; horizontal arrival does not search unobserved terrain above/below the barrier"
        : "";
    return `; target is ${signedDy}y from current feet (y=${Math.floor(feet.y)} -> target.y=${Math.floor(intent.target.position.y)}${metricNote})`;
  })();
  const waypointNote =
    isTravelMaxSearchEdges && !hasTargetOrBlockedDetail
      ? `no route found within ${state.limits.maxSearchEdges} search edges (target may be behind a barrier, cliff, or unobserved gap; try a closer intermediate waypoint)`
      : null;
  const lastDetail =
    waypointNote !== null
      ? rawLastStopDetail !== null && rawLastStopDetail.length > 0
        ? truncateDetail(`${rawLastStopDetail}; ${waypointNote}`)
        : waypointNote
      : rawLastStopDetail;
  const detail =
    budgetDetail !== null
      ? lastDetail !== null && !lastDetail.includes(budgetDetail)
        ? `${budgetDetail}; ${lastDetail}`
        : budgetDetail
      : lastDetail;
  const editNote =
    status !== "ARRIVED" &&
    status !== "STOPPED" &&
    status !== "CANCELLED" &&
    state.lastEditDiagnostic !== null &&
    (detail === null || !detail.includes(state.lastEditDiagnostic))
      ? `edit_assist: ${state.lastEditDiagnostic}`
      : null;
  if (detail === null) {
    if (editNote !== null) return `; detail=${editNote}`;
    return stopReason === "unsupported_continuous_feet_target"
      ? '; detail=exact continuous feet target beyond 1 block (use arrival: { kind: "near", radius: 1 } or target.kind: "cell")'
      : "";
  }
  const latticeTip = detail.includes("start-relative horizontal lattice")
    ? " (use arrival: { kind: \"near\", radius: 1 } for non-grid targets)"
    : "";
  const frontLoadEdit =
    editNote !== null &&
    state.lastEditDiagnostic !== null &&
    isHighSignalEditDiagnostic(state.lastEditDiagnostic);
  return frontLoadEdit
    ? `; detail=${editNote}; ${detail}${latticeTip}${verticalOffsetNote}`
    : `; detail=${detail}${latticeTip}${verticalOffsetNote}${editNote === null ? "" : `; ${editNote}`}`;
}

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
  readonly editAuthorization: NormalizedNavigationEditAuthorization | null;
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
  readonly maxAscent: number | null;
  readonly stop: NonNullable<MinecraftExploreRequest["stop"]>;
  readonly allowedModes: readonly MinecraftNavigationMode[];
  readonly frontierPolicy: "probe" | "stop";
  readonly editAuthorization: NormalizedNavigationEditAuthorization | null;
}

interface DelegationRecord {
  readonly id: string;
  readonly kind: MinecraftNavigationTaskKind;
  readonly intentKey: string;
  readonly scope: MinecraftNavigationScope | null;
  readonly limits: MinecraftNavigationLimits;
  readonly used: MinecraftNavigationUsage;
  readonly editsUsed: number;
  readonly completed: boolean;
  readonly displacementUnknown: boolean;
  readonly exploreOrigin: MinecraftNavigationVec3 | null;
}

/**
 * A route candidate retained for one active run. The run's `RunState` already
 * holds the frozen `intentKey` and scope, so they cannot be mixed with another
 * delegation; `transitions` is the bounded target window and `nextIndex` the
 * cursor advanced only from measured checkpoints, never from a planned step
 * count. A continuation is a new run and searches again.
 */
interface RetainedRoute {
  readonly transitions: readonly MinecraftRouteTransition[];
  readonly nextIndex: number;
}

interface ExploreCorridor {
  readonly origin: MinecraftNavigationVec3;
  readonly bearing: { readonly x: number; readonly z: number };
  readonly maxLateral: number;
  readonly distance: number;
  readonly maxDescent: number | null;
  readonly maxAscent: number | null;
}

interface TransitionCheck {
  readonly kind: MinecraftNavigationMode;
  readonly from: MinecraftNavigationVec3;
  readonly to: MinecraftNavigationVec3;
  readonly plannedFrom?: MinecraftNavigationVec3;
}

interface RouteSearchArrival {
  readonly kind: "exact" | "near";
  readonly radius?: number;
  readonly coordinates?: "continuous" | "cell";
}

interface DiagonalSynthesis {
  readonly route: RetainedRoute;
  readonly transitions: readonly MinecraftRouteTransition[];
  /** The one edge that was already verified; the plan skips it. */
  readonly check: TransitionCheck;
}

interface RunState {
  readonly intentKey: string;
  scope: MinecraftNavigationScope | null;
  limits: MinecraftNavigationLimits;
  used: MinecraftNavigationUsage;
  /** Candidate to consume before searching again; null means search next. */
  route: RetainedRoute | null;
  /** True when `route` comes from a complete `FOUND` search rather than a partial prefix. */
  routeIsComplete: boolean;
  /**
   * Executable transitions of the most recent search result. Unlike `route`
   * this cache survives `discardRoute`, so an exhausted search budget can
   * still finish a prefix the search already computed and verified.
   */
  prefixTransitions: readonly MinecraftRouteTransition[] | null;
  /**
   * Unified relay pipeline: measured corridor relays first, footprint shaft
   * relays as the vertical fallback. Waypoints are routing hints only.
   */
  shaftWaypoints: readonly MinecraftNavigationVec3[] | null;
  shaftWaypointIndex: number;
  /** Full directed bucket path aligned with a corridor relay plan. */
  relayBucketKeys: readonly string[] | null;
  relaySource: "corridor" | "shaft" | null;
  /** A proactive or reactive relay resolution was already tried in this run. */
  relayAttempted: boolean;
  /** Pre-warm check for complete measured corridors before walking a partial prefix already ran. */
  prefixCorridorPrewarmChecked: boolean;
  /** Caller-recoverable tool refusal encountered on a corridor relay, cleared on forward progress. */
  preservedRelayToolRefusal: string | null;
  /**
   * A stalled corridor relay plan was already reported and replanned once after
   * `route_oscillation`; a second oscillation stops instead of replanning.
   */
  corridorOscillationReplanned: boolean;
  /**
   * Number of times an unreachable corridor relay plan was replanned onto an
   * alternative measured corridor in this run (bounded by `MAX_CORRIDOR_BLOCKED_REPLANS`).
   */
  corridorBlockedReplans: number;
  /** Set while an authorized local edit (dig/bridge) executes; never recorded. */
  editAssistActive: boolean;
  readonly runStartedAt: number;
  readonly trace: MinecraftNavigationVec3[];
  readonly segments: MinecraftNavigationSegmentReceipt[];
  readonly actions: MinecraftActionResult[];
  readonly captureIds: string[];
  readonly searchRuns: MinecraftNavigationEvidence["spatialSearchRuns"][number][];
  readonly diagnostics: string[];
  lastMeasure: MinecraftNavigationMeasure | null;
  /** True when the most recent settle poll returned without grounded solid support. */
  lastSettleUnresolved: boolean;
  startPose: MinecraftNavigationVec3 | null;
  entryHeldDigTool: string | null;
  mainInventoryToolMoved: boolean;
  changedCells: number;
  insertedCells: number;
  changedSections: number;
  lastSighting: MinecraftNavigationSighting | null;
  lastFrontier: MinecraftRouteFrontierResult["frontier"] | null;
  frontierBoundaries: string[];
  pendingFrontier: MinecraftNavigationVec3 | null;
  /** Boundaries already re-read in this run, so a no-change edge is not retried. */
  frontierObservationKeys: Set<string>;
  /** Frontier probe stances already targeted from the same feet cell. */
  triedFrontierKeys: Set<string>;
  /** A dispatched movement could not be measured; never report it as zero. */
  displacementUnknown: boolean;
  /** Most recent capture ingested into the owner, to avoid duplicates. */
  lastIngestedCaptureId: string | null;
  bestGoalProgress: number | null;
  segmentsSinceProgress: number;
  /** The exact-feet horizontal offset was validated at the delegation start. */
  feetTargetOffsetChecked: boolean;
  /** Observed standing point for a delegated partial surface or feet corner. */
  standingTarget: MinecraftNavigationVec3 | null;
  /** Bounded local exact-feet alignment attempts. */
  exactAlignmentAttempts: number;
  /** Most recent boundary or verification failure detail for non-success summaries. */
  lastStopDetail: string | null;
  /** Most recent refusal/failure diagnostic from authorized local edit-assist in the current replan. */
  lastEditDiagnostic: string | null;
  /** Most recent route search result in this run, used for stop diagnostics. */
  lastSearch: MinecraftRouteSearchResult | null;
  /** Bounded sub-cell centering attempt counts per integer cell in this run. */
  readonly cellCenteringAttempts: Map<string, number>;
  /** Execution failures observed while running this delegation. */
  readonly failedTransitions: Map<string, MinecraftRouteTransitionAvoidance>;
  readonly failedStanceCounts: Map<string, number>;
  /** Execution replans since the last measured improvement toward the goal. */
  executionReplans: number;
  /** At most one retry of a stale walk window before the next movement. */
  staleWalkRetry: "pending" | "used" | null;
  /** Initial measured remaining distance for progress-based near_end reporting. */
  initialRemainingDistance: number | null;
  /** Whether a progress-based near_end update has already been emitted. */
  nearEndEmitted: boolean;
  /** Confirmed block edits across all runs of the delegation. */
  editsUsed: number;
  /** Blocked boundary cells already attempted for local edit in this run. */
  triedEditKeys: Set<string>;
  /** Footholds abandoned by recent downward local edits, newest last. */
  descentTrail: readonly DescentTrailEntry[];
  /** Sign of the vertical delta of the last successful local edit step; 0 when none. */
  previousStepDy: number;
  /** Consecutive solid-rock dig steps without entering an open walkable corridor (>=1.75m). */
  consecutiveSolidRockDigSteps: number;
  /** Whether a near-arrival standable target re-anchor was already attempted. */
  anchoredNearTargetTried: boolean;
  /** Whether post-search near-arrival column resolution has already been checked. */
  nearAnchorChecked: boolean;
  /** Lowest-Y reachable point observed in spatial route searches during this run. */
  deepestReachable: MinecraftNavigationVec3 | null;
  /** Count of executed single-step drops >= 2 blocks (cannot be retraced by walk/jump). */
  oneWayDrops: number;
  /** Tallest executed one-way drop height in blocks during this run. */
  maxOneWayDrop: number;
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
  readonly failedTransitionKey: string | null;
  readonly stopReason: string | null;
  readonly measure: MinecraftNavigationMeasure | null;
  readonly snapshot: MinecraftObservationSnapshot | null;
  readonly receipt: MinecraftNavigationSegmentReceipt;
  /** Measured waypoint progress for a multi-cell walk window; null otherwise. */
  readonly progress: MinecraftWaypointProgress | null;
}

function walkWindowDistance(
  start: MinecraftNavigationVec3,
  points: readonly MinecraftNavigationVec3[]
): number {
  return points.reduce((sum, point, i) => sum + horizontalDistance(points[i - 1] ?? start, point), 0);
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

function normalizeTravel(
  request: MinecraftTravelRequest
): FrozenTravelIntent | string {
  if (typeof request.delegationId !== "string" || request.delegationId.length === 0) {
    return "delegationId must be a non-empty string";
  }
  const editAuthorization = normalizeNavigationEditAuthorization(
    request.editAuthorization
  );
  if (typeof editAuthorization === "string") return editAuthorization;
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
  const allowFrontier = request.arrival?.allowFrontier;
  if (allowFrontier !== undefined && typeof allowFrontier !== "boolean") {
    return "arrival.allowFrontier must be boolean";
  }
  let arrival: MinecraftTravelArrival;
  if (request.arrival === undefined) {
    arrival =
      target.kind === "reach-block"
        ? Object.freeze({ kind: "reach-block" })
        : target.kind === "feet" && Number.isInteger(target.position.x) && Number.isInteger(target.position.z)
          ? Object.freeze({ kind: "near", radius: FEET_CELL_ALIGNMENT_RADIUS })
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
    arrival: allowFrontier === undefined ? arrival : Object.freeze({ ...arrival, allowFrontier }),
    allowedModes,
    targetSource: request.targetSource ?? null,
    editAuthorization,
  });
}

function normalizeExplore(
  request: MinecraftExploreRequest,
  fallbackOrigin: MinecraftNavigationVec3 | null
): FrozenExploreIntent | string {
  if (typeof request.delegationId !== "string" || request.delegationId.length === 0) {
    return "delegationId must be a non-empty string";
  }
  const editAuthorization = normalizeNavigationEditAuthorization(
    request.editAuthorization
  );
  if (typeof editAuthorization === "string") return editAuthorization;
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
  if (request.descend !== undefined && typeof request.descend !== "boolean") {
    return "descend must be a boolean";
  }
  if (request.descend === true && request.maxDescent !== undefined) {
    return "descend=true cannot be combined with maxDescent";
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
  if (
    request.maxAscent !== undefined &&
    (typeof request.maxAscent !== "number" ||
      !Number.isFinite(request.maxAscent) ||
      request.maxAscent < 0 ||
      request.maxAscent > 128)
  ) {
    return "maxAscent must be a finite number in [0, 128]";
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
    maxDescent: request.descend === true ? null : (request.maxDescent ?? 8),
    maxAscent: request.maxAscent ?? null,
    stop,
    allowedModes,
    frontierPolicy: request.unknownFrontierPolicy ?? "probe",
    editAuthorization,
  });
}

function isIntegralOffset(a: number, b: number): boolean {
  const delta = a - b;
  return Math.abs(delta - Math.round(delta)) <= 1e-6;
}

/**
 * Returns the exact target point when a fractional exact-feet target is within
 * the local alignment band and walking is authorized; null otherwise.
 */
function exactAlignmentPoint(
  intent: FrozenTravelIntent,
  feet: MinecraftNavigationVec3
): MinecraftNavigationVec3 | null {
  if (intent.target.kind !== "feet" || intent.arrival.kind !== "exact") {
    return null;
  }
  if (!intent.allowedModes.includes("walk")) return null;
  const target = intent.target.position;
  const fractional =
    !isIntegralOffset(target.x, feet.x) ||
    !isIntegralOffset(target.z, feet.z);
  if (!fractional) return null;
  const point = vec(target.x, feet.y, target.z);
  const distance = horizontalDistance(feet, point);
  if (
    distance < EXACT_ALIGNMENT_MIN_DISTANCE ||
    distance > EXACT_ALIGNMENT_RADIUS ||
    Math.abs(target.y - feet.y) > EXACT_ALIGNMENT_VERTICAL
  ) {
    return null;
  }
  return point;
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
      editAuthorization: intent.editAuthorization,
    });
  }
  return JSON.stringify({
    kind: "explore",
    direction: intent.direction,
    origin: intent.origin,
    distance: intent.distance,
    maxLateral: intent.maxLateral,
    maxDescent: intent.maxDescent,
    maxAscent: intent.maxAscent,
    stop: intent.stop,
    allowedModes: intent.allowedModes,
    frontierPolicy: intent.frontierPolicy,
    editAuthorization: intent.editAuthorization,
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
  return reason === "lateral_drift" || reason === "descent_limit" || reason === "ascent_limit"
    ? "BLOCKED"
    : "STOPPED";
}

export function createMinecraftNavigation(
  dependencies: MinecraftNavigationDependencies
): MinecraftNavigation {
  const body = dependencies.body;
  const spatial = dependencies.spatial;
  const footprintMemory = footprintMemoryOf(spatial);
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? ((ms: number) => defaultSleep(ms));
  const continuousElevation = dependencies.continuousElevation === true;
  const autoReconcileUnknown = dependencies.autoReconcileUnknown === true;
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

  function isNonRetriableSegmentStop(stopReason: string | null): boolean {
    return (
      stopReason === "action_unknown" ||
      stopReason === "connection_lost" ||
      stopReason === "environment_changed" ||
      stopReason === "shutdown" ||
      stopReason === "measure_unavailable"
    );
  }

  function throwIfFatalCenteringStop(stopReason: string | null): void {
    if (stopReason === "cancelled") {
      throw new NavigationStop("cancelled", "cancelled");
    }
    if (stopReason === "timeout") {
      throw new NavigationStop("timeout", "action_timeout");
    }
    if (isNonRetriableSegmentStop(stopReason)) {
      throw new NavigationStop("blocked", stopReason!);
    }
    if (unresolved !== null) {
      throw new NavigationStop("blocked", "unknown_recovery_required");
    }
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
      const parts: string[] = [];
      if (diagnostics.adapterWorldIdentity !== identity.worldIdentity) {
        parts.push(
          `worldIdentity spatial=${diagnostics.adapterWorldIdentity} adapter=${identity.worldIdentity}`
        );
      }
      if (diagnostics.sourceEpoch !== identity.sourceEpoch) {
        parts.push(
          `sourceEpoch spatial=${diagnostics.sourceEpoch} adapter=${identity.sourceEpoch}`
        );
      }
      return {
        scope: null,
        problem: `the spatial owner does not belong to the adapter's current world/epoch (${parts.join("; ")})`,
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
    const snapshot = body.captureSnapshot({ navigationSampleRadius: 4 });
    const measure = measureOf(snapshot);
    if (measure.onlineState !== "online" || measure.feet === null) return null;
    return { snapshot, measure };
  }

  function refreshLastMeasure(state: RunState): MinecraftObservationSnapshot | undefined {
    try {
      const final = measureNow();
      if (final !== null) state.lastMeasure = final.measure;
      return final?.snapshot;
    } catch (error) {
      state.diagnostics.push(`final position read failed: ${String(error)}`);
    }
  }

  /**
   * Feeds one measured, grounded, non-edit-assist walking transition into the
   * owner's disposable corridor lattice. Planned routes and temporary
   * dig/bridge hops are never recorded, so clearing the lattice cannot change
   * voxel truth or any capability.
   */
  function recordCorridorPoint(
    state: RunState,
    intent: FrozenTravelIntent | FrozenExploreIntent,
    dimension: string,
    feet: MinecraftNavigationVec3,
    observedAt: number
  ): void {
    if (typeof spatial.recordCorridorTransition !== "function") return;
    const feetCell = vec(Math.floor(feet.x), feetCellY(feet.y), Math.floor(feet.z));
    let isDoorway: boolean | undefined;
    if (typeof body.readBlocks === "function") {
      try {
        const { facts } = body.readBlocks([
          feetCell,
          vec(feetCell.x, feetCell.y + 1, feetCell.z),
        ]);
        const observed = facts.filter(
          (fact) => fact.status === "observed" && fact.block !== null
        );
        if (observed.length > 0) {
          isDoorway = observed.some((fact) => DOORWAY_BLOCK.test(fact.block!));
        }
      } catch {
        // Doorway detection is optional evidence; an unreadable cell stays unknown.
      }
    }
    try {
      spatial.recordCorridorTransition({
        dim: dimension,
        position: feet,
        observedAt,
        operationId: intent.delegationId,
        bidirectional: true,
        ...(isDoorway === undefined ? {} : { isDoorway }),
      });
    } catch (error) {
      state.diagnostics.push(`corridor transition was not recorded: ${String(error)}`);
    }
  }

  function recordCorridorTransition(
    state: RunState,
    intent: FrozenTravelIntent | FrozenExploreIntent,
    measure: MinecraftNavigationMeasure,
    crossedWaypoints?: readonly MinecraftNavigationVec3[]
  ): void {
    if (typeof spatial.recordCorridorTransition !== "function") return;
    if (state.editAssistActive) return;
    if (measure.onlineState !== "online" || measure.onGround !== true) return;
    if (measure.feet === null || measure.support === null || measure.support.block === null) {
      return;
    }
    if (crossedWaypoints !== undefined && crossedWaypoints.length > 0) {
      for (const waypoint of crossedWaypoints) {
        recordCorridorPoint(state, intent, measure.dimension, waypoint, measure.capturedAt);
      }
    }
    recordCorridorPoint(state, intent, measure.dimension, measure.feet, measure.capturedAt);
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

  function scheduleRemaining(state: RunState, at = now()): number {
    const projected = state.used.wallTimeMs + Math.max(0, at - state.runStartedAt);
    return Math.max(0, state.limits.maxWallTimeMs - projected);
  }

  function discardRoute(state: RunState): void {
    state.route = null;
    state.routeIsComplete = false;
  }

  function beginStaleWalkRetry(state: RunState): boolean {
    if (state.staleWalkRetry !== "pending") return false;
    if (state.used.replans >= state.limits.maxReplans) throw new NavigationStop("budget", "maxReplans");
    charge(state, { replans: 1 });
    state.staleWalkRetry = "used";
    return true;
  }

  function invalidateWalkWindow(state: RunState, detail: string): null {
    discardRoute(state);
    state.lastStopDetail = detail;
    state.diagnostics.push(detail);
    if (state.staleWalkRetry !== null) throw new NavigationStop("blocked", "stale_walk_window");
    state.staleWalkRetry = "pending";
    return null;
  }

  /**
   * Takes the remaining suffix of a retained candidate when the measured
   * stance can reconnect to its next absolute waypoint. A stance outside the
   * reconnect band discards the candidate, so the next iteration searches from
   * what was actually measured instead of carrying a stale route.
   */
  function takeRetainedTransitions(
    state: RunState,
    feet: MinecraftNavigationVec3
  ): readonly MinecraftRouteTransition[] | null {
    const route = state.route;
    if (route === null) return null;
    if (route.nextIndex >= route.transitions.length) {
      discardRoute(state);
      return null;
    }
    const next = route.transitions[route.nextIndex]!;
    if (
      horizontalDistance(feet, next.from) > ROUTE_REANCHOR_HORIZONTAL ||
      Math.abs(feet.y - next.from.y) > ROUTE_REANCHOR_VERTICAL
    ) {
      discardRoute(state);
      return null;
    }
    return route.transitions.slice(route.nextIndex);
  }

  /**
   * Resumes the remaining suffix of the last verified search prefix when the
   * search budget is already exhausted. The search budget gates new searches,
   * not the execution of a candidate that was already computed; every resumed
   * segment still passes through the normal live verification, safety,
   * cancellation, hostile-watch, segment, action, distance and wall-time gates.
   *
   * Only a travel intent whose last search returned a `FOUND` route or a
   * `BUDGET_EXHAUSTED` prefix is resumed, and only from a transition whose
   * `from` cell reconnects to the current measured stance. Returns null when
   * nothing executable remains from this stance, so the normal budget stop is
   * still reported. A transition already reached from its `to` side is skipped
   * so a consumed prefix endpoint cannot loop.
   */
  function resumeExhaustedSearchPrefix(
    state: RunState,
    intent: FrozenTravelIntent | FrozenExploreIntent,
    feet: MinecraftNavigationVec3
  ): readonly MinecraftRouteTransition[] | null {
    if (intent.kind !== "travel") return null;
    if (exhaustedSearchField(state.limits, state.used) === null) return null;
    const search = state.lastSearch;
    if (search === null) return null;
    if (search.status !== "BUDGET_EXHAUSTED" && search.status !== "FOUND") {
      return null;
    }
    const cached = state.prefixTransitions;
    if (cached === null || cached.length === 0) return null;
    let bestIndex = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let index = 0; index < cached.length; index += 1) {
      const transition = cached[index]!;
      const failedKey = `${stanceCellKey(transition.from)}->${stanceCellKey(transition.to)}|${transition.kind}`;
      if (state.failedTransitions.has(failedKey)) continue;
      const horizontal = horizontalDistance(feet, transition.from);
      if (horizontal > ROUTE_REANCHOR_HORIZONTAL) continue;
      if (Math.abs(feet.y - transition.from.y) > ROUTE_REANCHOR_VERTICAL) continue;
      // Skip a transition the body already stands past (its destination is
      // closer than its origin), so the consumed tail of a prefix cannot be
      // replayed indefinitely.
      if (
        horizontalDistance(feet, transition.to) <= ROUTE_REANCHOR_HORIZONTAL &&
        Math.abs(feet.y - transition.to.y) <= ROUTE_REANCHOR_VERTICAL &&
        horizontalDistance(feet, transition.to) < horizontal
      ) {
        continue;
      }
      if (horizontal < bestDistance) {
        bestDistance = horizontal;
        bestIndex = index;
      }
    }
    if (bestIndex < 0) return null;
    state.route = { transitions: cached, nextIndex: bestIndex };
    state.routeIsComplete = false;
    state.diagnostics.push(
      `resuming verified search prefix at transition ${bestIndex + 1}/${cached.length} after the search budget was exhausted`
    );
    return cached.slice(bestIndex);
  }

  /** Advances by the checkpoints a walk window reported as measured. */
  function advanceRetainedBy(state: RunState, count: number): void {
    const route = state.route;
    if (route === null || count <= 0) return;
    state.route = {
      transitions: route.transitions,
      nextIndex: Math.min(route.transitions.length, route.nextIndex + count),
    };
  }

  /**
   * Advances the retained cursor by checkpoints the body measurably crossed.
   * A short step does not move the cursor past a waypoint it never reached.
   * Exhaustion is decided by `takeRetainedTransitions` next iteration.
   */
  function advanceRetainedRoute(
    state: RunState,
    from: MinecraftNavigationVec3,
    plan: SegmentPlan,
    measured: MinecraftNavigationVec3
  ): void {
    const route = state.route;
    if (route === null) return;
    if (plan.kind !== "walk") {
      // Classification only leaves a non-walk segment unstopped after a
      // confirmed landing (or climbable stance) within tolerance.
      state.route = {
        transitions: route.transitions,
        nextIndex: Math.min(route.transitions.length, route.nextIndex + plan.cells),
      };
      return;
    }
    // Waypoint plans advance through measured waypoint progress instead.
    const length = Math.hypot(plan.delta.x, plan.delta.z);
    const ux = plan.delta.x / length;
    const uz = plan.delta.z / length;
    const dx = measured.x - from.x;
    const dz = measured.z - from.z;
    const along = dx * ux + dz * uz;
    const lateral = Math.abs(dx * uz - dz * ux);
    if (lateral > CHECKPOINT_LATERAL_LIMIT) return;
    const crossed = Math.max(
      0,
      Math.min(
        plan.cells,
        Math.floor(along / length + CHECKPOINT_CROSS_SECTION)
      )
    );
    state.route = {
      transitions: route.transitions,
      nextIndex: route.nextIndex + crossed,
    };
  }

  function isMeasuredOnClimbable(feet: MinecraftNavigationVec3 | null): boolean {
    if (feet === null || typeof body.readBlocks !== "function") return false;
    const fx = Math.floor(feet.x);
    const fy = Math.floor(feet.y);
    const fz = Math.floor(feet.z);
    const { facts } = body.readBlocks([
      { x: fx, y: fy, z: fz },
      { x: fx, y: fy - 1, z: fz },
    ]);
    return facts.some(
      (fact) =>
        fact.status === "observed" &&
        fact.block !== null &&
        CLIMBABLE_BLOCK_NAMES.has(fact.block.replace(/^minecraft:/, ""))
    );
  }

  function isMeasuredOverOpenAir(
    feet: MinecraftNavigationVec3 | null,
    snapshot?: MinecraftObservationSnapshot
  ): boolean {
    if (feet === null || typeof body.readBlocks !== "function") return false;
    if (snapshot !== undefined && isInFluid(snapshot)) return false;
    const cellY = feetCellY(feet.y);
    const cells = standingFootprintCells(feet).flatMap(({ x, z }): MinecraftBlockPosition[] => [
      { x, y: cellY - 1, z },
      { x, y: cellY, z },
    ]);
    const { facts } = body.readBlocks(cells);
    if (facts.length !== cells.length) return false;
    return facts.every(
      (fact) =>
        fact.status === "observed" &&
        fact.block !== null &&
        AIR_BLOCKS.has(fact.block.replace(/^minecraft:/, ""))
    );
  }

  async function measureAfterMovement(
    state: RunState,
    signal: AbortSignal,
    expected?: MinecraftNavigationVec3,
    allowClimbableUnsettled = false
  ): Promise<{ snapshot: MinecraftObservationSnapshot; measure: MinecraftNavigationMeasure } | null> {
    const settled = (value: {
      readonly snapshot: MinecraftObservationSnapshot;
      readonly measure: MinecraftNavigationMeasure;
    }): boolean => {
      if (
        allowClimbableUnsettled &&
        expected !== undefined &&
        value.measure.feet !== null &&
        horizontalDistance(value.measure.feet, expected) <= 0.65 &&
        Math.abs(value.measure.feet.y - expected.y) <= 0.6 &&
        (value.measure.onGround === true ||
          typeof body.readBlocks !== "function" ||
          isMeasuredOnClimbable(value.measure.feet))
      ) {
        return true;
      }
      return (
        value.measure.onGround === true &&
        !isMeasuredOverOpenAir(value.measure.feet, value.snapshot) &&
        (expected === undefined ||
          (value.measure.feet !== null &&
            landingReached(value.measure.feet, expected)))
      );
    };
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
    if (settled(latest)) {
      state.lastSettleUnresolved = false;
      return latest;
    }
    const deadline =
      now() +
      Math.min(
        MAX_LANDING_WAIT_MS,
        state.limits.perSegmentTimeoutMs,
        Math.max(0, scheduleRemaining(state))
      );
    // A stuck or fixed test clock must not turn the bounded wait into a loop.
    let attempts = 0;
    while (now() < deadline && attempts < 16) {
      attempts += 1;
      if (signal.aborted || (state.scope !== null && scopeChanged(state.scope))) break;
      await sleep(LANDING_POLL_MS, signal);
      try {
        latest = measureNow();
      } catch {
        break;
      }
      if (latest === null) return null;
      if (settled(latest)) {
        state.lastSettleUnresolved = false;
        return latest;
      }
      if (expected === undefined && isInFluid(latest.snapshot)) {
        state.lastSettleUnresolved = true;
        return latest;
      }
    }
    state.lastSettleUnresolved = true;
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
      if (!report.ok && report.rejections.length > 0) {
        const detail = report.rejections
          .slice(0, 3)
          .map((item) => `${item.code}: ${item.detail}`)
          .join("; ");
        state.diagnostics.push(`spatial ingestion rejected (${report.rejected}): ${detail}`);
      }
      const insertedCells = report.insertedCells ?? report.changedCells;
      state.changedCells += report.changedCells;
      state.insertedCells += insertedCells;
      state.changedSections += report.changedSections;
      return Object.freeze({
        accepted: report.accepted,
        changedCells: report.changedCells,
        insertedCells,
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

  function isOffCellCenter(pose: MinecraftNavigationVec3): boolean {
    return (
      Math.abs(pose.x - (Math.floor(pose.x) + 0.5)) > MIN_SUBCELL_CENTERING_STEP ||
      Math.abs(pose.z - (Math.floor(pose.z) + 0.5)) > MIN_SUBCELL_CENTERING_STEP
    );
  }

  function hasExhaustedCellCentering(state: RunState, cellKey: string): boolean {
    return (state.cellCenteringAttempts.get(cellKey) ?? 0) >= MAX_CELL_CENTERING_ATTEMPTS;
  }

  function recordCellCenteringAttempt(state: RunState, cellKey: string): void {
    state.cellCenteringAttempts.set(
      cellKey,
      (state.cellCenteringAttempts.get(cellKey) ?? 0) + 1
    );
  }

  function hasLocalFailedTransition(
    state: RunState,
    feet: MinecraftNavigationVec3
  ): boolean {
    if (state.failedTransitions.size === 0) return false;
    const currentKey = stanceCellKey(feet);
    for (const entry of state.failedTransitions.values()) {
      if (stanceCellKey(entry.fromCell) === currentKey) return true;
    }
    return false;
  }

  function canCalibrateTravelSearch(
    state: RunState,
    feet: MinecraftNavigationVec3
  ): boolean {
    if (feet.y - Math.floor(feet.y) > FEET_CELL_SURFACE_TOLERANCE) return true;
    return !hasExhaustedCellCentering(state, stanceCellKey(feet));
  }

  async function searchRoute(
    state: RunState,
    intent: FrozenTravelIntent | FrozenExploreIntent,
    target: MinecraftNavigationVec3,
    arrival: RouteSearchArrival,
    goalMetric: "3d" | "horizontal",
    corridor: ExploreCorridor | undefined,
    signal: AbortSignal,
    options?: {
      readonly ignoreTravelDescentLimit?: boolean;
      readonly feetOverride?: MinecraftNavigationVec3;
      readonly maxNodesCap?: number;
      readonly maxYCap?: number;
      readonly useLocalBox?: boolean;
      readonly wallDetour?: boolean;
    }
  ): Promise<MinecraftRouteSearchResult> {
    const feet = options?.feetOverride ?? state.lastMeasure?.feet ?? target;
    const searchCorridor =
      corridor === undefined
        ? undefined
        : (() => {
            const currentAlong = project(
              corridor.origin,
              corridor.bearing,
              feet
            ).along;
            const backtrackMargin =
              corridor.maxLateral === 0
                ? 0.05
                : Math.min(12, Math.max(2, Math.floor(corridor.maxLateral / 3)));
            return {
              origin: corridor.origin,
              bearing: corridor.bearing,
              maxLateral: corridor.maxLateral,
              minAlong: currentAlong - backtrackMargin,
              maxAlong: Math.max(
                corridor.distance + EXPLORE_DISTANCE_TOLERANCE,
                currentAlong + EXPLORE_DISTANCE_TOLERANCE
              ),
            };
          })();
    const minY = intent.kind === "explore"
      ? intent.maxDescent === null ? undefined : intent.origin.y - intent.maxDescent
      : options?.ignoreTravelDescentLimit === true
        ? undefined
        : target.y >= feet.y - 2.05
          ? Math.floor(Math.min(feet.y, target.y)) - 2
          : undefined;
    const exploreMaxY = intent.kind === "explore" && intent.maxAscent !== null
      ? intent.origin.y + intent.maxAscent
      : undefined;
    const maxY = exploreMaxY === undefined || options?.maxYCap === undefined
      ? exploreMaxY ?? options?.maxYCap
      : Math.min(exploreMaxY, options.maxYCap);
    const distXZ = horizontalDistance(feet, target);
    const padXZ = 16;
    const padY = 6;
    const localBox = options?.useLocalBox === true && intent.kind !== "explore" && searchCorridor === undefined &&
      distXZ <= LOCAL_BOX_MAX_HORIZONTAL && Math.abs(target.y - feet.y) <= LOCAL_BOX_MAX_VERTICAL
      ? {
          corridor: {
            origin: feet,
            bearing: distXZ > 1e-6 ? { x: target.x - feet.x, z: target.z - feet.z } : { x: 1, z: 0 },
            maxLateral: padXZ,
            minAlong: -padXZ,
            maxAlong: distXZ > 1e-6 ? distXZ + padXZ : padXZ,
          },
          minY: Math.max(minY ?? -Infinity, Math.min(feet.y, target.y) - padY),
          maxY: Math.min(maxY ?? Infinity, Math.max(feet.y, target.y) + padY),
        }
      : undefined;
    const longTravel = intent.kind === "travel" && options?.ignoreTravelDescentLimit !== true &&
      distance3d(feet, target) > 48;
    const verticalTravel = intent.kind === "travel" && options?.ignoreTravelDescentLimit !== true &&
      Math.abs(target.y - feet.y) >= 8;
    const searchStartedAt = now();
    const remaining = scheduleRemaining(state, searchStartedAt);
    if (remaining <= 0) throw new NavigationStop("timeout", "maxWallTimeMs");
    const perSearchMs = Math.min(
      options?.ignoreTravelDescentLimit === true
        ? SEARCH_TIME_DESCENT_RETRY_MS
        : longTravel || options?.wallDetour
          ? SEARCH_TIME_LONG_MS
          : verticalTravel
            ? SEARCH_TIME_VERTICAL_MS
            : SEARCH_TIME_BASE_MS,
      remaining
    );
    const result = await spatial.searchRouteCandidate({
      dim: state.scope?.dimension ?? body.readEnvironmentIdentity().dimension,
      target,
      body: Object.freeze({
        feet,
        width: 0.6,
        height: 1.8,
        pose: "standing" as const,
      }),
      rules,
      arrival,
      goalMetric,
      allowed: intent.allowedModes,
      ...(state.failedTransitions.size === 0
        ? {}
        : { avoidTransitions: [...state.failedTransitions.values()] }),
      calibrate: (intent.allowedModes.includes("walk") ||
        intent.allowedModes.includes("drop") ||
        intent.allowedModes.includes("ladder")) &&
        canCalibrateTravelSearch(state, feet),
      ...(minY === undefined ? {} : { minY }),
      ...(maxY === undefined ? {} : { maxY }),
      ...(searchCorridor === undefined ? {} : { corridor: searchCorridor }),
      ...localBox,
      geometryLimits: { maxJumpDistance: MAX_JUMP_DISTANCE },
      budget: {
        maxNodes: Math.max(
          1,
          Math.min(
            options?.maxNodesCap ?? Number.POSITIVE_INFINITY,
            state.limits.maxSearchNodes - state.used.searchNodes
          )
        ),
        maxEdges: Math.max(1, state.limits.maxSearchEdges - state.used.searchEdges),
        maxSurfaceReads: Math.max(
          1,
          state.limits.maxSurfaceReads - state.used.surfaceReads
        ),
        // The backend requires a positive per-search cap. The cumulative
        // preparation budget is enforced through maxPrepareSections; when it
        // is exhausted this leaves one read to the backend, not a prepared
        // retry.
        maxSections: Math.max(
          1,
          Math.min(longTravel ? 384 : 256, state.limits.maxSections - state.used.sectionsPrepared)
        ),
        maxSearchMs: perSearchMs,
        deadlineMs: searchStartedAt + perSearchMs,
        maxPrepareSections: Math.max(
          0,
          Math.min(
            longTravel ? 320 : verticalTravel ? 192 : 96,
            state.limits.maxSections - state.used.sectionsPrepared
          )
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
    const candidateDeepest = result.deepestReachable ?? result.prefix?.endpoint ?? null;
    if (
      candidateDeepest !== null &&
      (state.deepestReachable === null || candidateDeepest.y < state.deepestReachable.y - 0.05)
    ) {
      state.deepestReachable = copyVec(candidateDeepest);
    }
    // A short straight-line trip can need a longer search around a wall. Retry only
    // a timed-out local search with collision evidence and no prefix to execute.
    const wallDetour = localBox !== undefined && intent.kind === "travel" &&
      result.status === "BUDGET_EXHAUSTED" && result.budget === "time" &&
      distance3d(feet, travelSearchTarget(state, intent, feet).target) <= 16 &&
      (result.prefix === null || result.prefix.atStart || result.prefix.transitions.length === 0) &&
      result.boundaries.some(boundary => boundary.status === "BLOCKED" && SOLID_OBSTRUCTION.test(boundary.reason));
    // An elevation rejection matters here only when the box tightened that cap.
    const localBoxElevationClipped =
      localBox !== undefined &&
      ((localBox.minY !== minY && (result.elevationRejected?.descent || result.reason === "descent_limit")) ||
        (localBox.maxY !== maxY && (result.elevationRejected?.ascent || result.reason === "ascent_limit")));
    const localBoxCorridorClipped =
      wallDetour ||
      result.corridorLimited ||
      result.stats.corridorSkipped > 0 ||
      localBoxElevationClipped ||
      result.boundaries.some(({ reason }) =>
        reason.includes("behind_corridor_window") || reason.includes("past_corridor_distance")
      );
    // In real terrain, touching even one unobserved wall cell inside the 16-block
    // local box turns a corridor-clipped search into `INSUFFICIENT_EVIDENCE` with
    // `corridorSkipped > 0` and `unavailableSections.length === 0`. Widen the box
    // whenever open candidates were actually clipped at the local box boundary.
    const localBoxInsufficientClipped =
      result.status === "INSUFFICIENT_EVIDENCE" &&
      result.unavailableSections.length === 0 &&
      (result.stats.corridorSkipped > 0 || localBoxElevationClipped);
    if (
      localBox !== undefined &&
      (((result.status === "NO_PATH_IN_MEMORY" || result.status === "BUDGET_EXHAUSTED") &&
        localBoxCorridorClipped) ||
        localBoxInsufficientClipped) &&
      exhaustedSearchField(state.limits, state.used) === null &&
      scheduleRemaining(state) > 0
    ) {
      assertDispatchAllowed(state, signal);
      return searchRoute(state, intent, target, arrival, goalMetric, corridor, signal, {
        ...options,
        useLocalBox: false,
        wallDetour,
      });
    }
    return result;
  }

  /**
   * Runs one live edge verification inside the cumulative verification budget.
   * A speculative probe (`chargeRejected: false`) is charged only when the
   * edge verifies OPEN, so a rejected synthesis cannot starve the
   * original-route fallback of its verification budget.
   */
  async function verifyLiveTransition(
    state: RunState,
    check: TransitionCheck,
    signal: AbortSignal,
    chargeRejected = true
  ): Promise<MinecraftRouteTransitionVerdict> {
    if (state.used.verifications >= state.limits.maxVerifications) {
      throw new NavigationStop("budget", "maxVerifications");
    }
    const verdict = await spatial.verifyRouteTransition({
      dim: body.readEnvironmentIdentity().dimension,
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
    if (chargeRejected || verdict.status === "OPEN") {
      charge(state, {
        verifications: 1,
        sectionsPrepared: Math.max(
          0,
          (verdict.preparation?.prepared ?? 0) -
            (verdict.preparation?.alreadyResident ?? 0)
        ),
      });
    }
    return verdict;
  }

  function sameTransitionCheck(a: TransitionCheck, b: TransitionCheck): boolean {
    return (
      a.kind === b.kind &&
      a.from.x === b.from.x &&
      a.from.y === b.from.y &&
      a.from.z === b.from.z &&
      a.to.x === b.to.x &&
      a.to.y === b.to.y &&
      a.to.z === b.to.z
    );
  }

  /**
   * Checks every planned waypoint against the frozen explore corridor before
   * any verification or dispatch. Lateral, along and descent limits are all
   * derived from the original bearing, origin and authorized distance.
   */
  function explorePlanViolation(
    intent: FrozenExploreIntent,
    plan: SegmentPlan
  ): string | null {
    const points = plan.waypoints ?? [plan.expectedTo];
    for (const point of points) {
      const projection = project(intent.origin, intent.bearing, point);
      if (projection.lateral > intent.maxLateral + 0.05) {
        return "lateral_drift";
      }
      // Match the live completion tolerance: a stance at distance - 0.5 is
      // already "distance met", so a plan may end this far past the cap.
      if (projection.along > intent.distance + EXPLORE_DISTANCE_TOLERANCE) {
        return "distance_limit";
      }
      if (
        intent.maxDescent !== null &&
        intent.origin.y - point.y > intent.maxDescent
      ) {
        return "descent_limit";
      }
      if (intent.maxAscent !== null && point.y - intent.origin.y > intent.maxAscent) {
        return "ascent_limit";
      }
    }
    return null;
  }

  async function verifyPlan(
    state: RunState,
    plan: SegmentPlan,
    actual: MinecraftNavigationVec3,
    signal: AbortSignal,
    preVerified: TransitionCheck | null = null
  ): Promise<{
    readonly ok: boolean;
    readonly reason: string;
    readonly detail: string;
    readonly failedCheck?: TransitionCheck;
    readonly failedStatus?: MinecraftRouteTransitionVerdict["status"];
  }> {
    const plannedFromIfMatching = (
      kind: MinecraftNavigationMode,
      target: MinecraftNavigationVec3,
      transition: MinecraftRouteTransition | undefined,
      perchedDrop = false
    ): { readonly plannedFrom: MinecraftNavigationVec3 } | Record<string, never> =>
      !perchedDrop &&
      (kind === "step" || kind === "drop") &&
      transition !== undefined &&
      Math.abs(target.x - transition.to.x) <= 1e-6 &&
      Math.abs(target.z - transition.to.z) <= 1e-6
        ? { plannedFrom: transition.from }
        : {};
    const checks: readonly TransitionCheck[] =
      plan.waypoints !== undefined
        ? plan.waypoints.map((waypoint, index) => {
            const transition = plan.transitions[index];
            const from = index === 0 ? actual : plan.waypoints![index - 1]!;
            const perchedDrop =
              index === 0 &&
              transition?.kind === "walk" &&
              from.y > waypoint.y + FEET_CELL_SURFACE_TOLERANCE &&
              from.y - waypoint.y <= MAX_WALK_STEP_HEIGHT;
            const kind: MinecraftNavigationMode =
              plan.kind === "ladder"
                ? "ladder"
                : transition?.kind === "step" || transition?.kind === "drop"
                  ? transition.kind
                  : perchedDrop
                    ? "drop"
                    : "walk";
            return Object.freeze({
              kind,
              from,
              to: waypoint,
              ...plannedFromIfMatching(kind, waypoint, transition, perchedDrop),
            });
          })
        : plan.kind === "walk"
          ? walkVerificationEndpoints(plan, actual).map((pair) =>
              Object.freeze({ kind: "walk" as const, ...pair })
            )
          : [
              // Only pass plannedFrom when the verified target still matches the
              // planned landing column; re-anchored step/drop targets verify from `actual`.
              Object.freeze({
                kind: plan.kind,
                from: actual,
                to: plan.expectedTo,
                ...plannedFromIfMatching(plan.kind, plan.expectedTo, plan.transitions[0]),
              }),
            ];
    let skip = preVerified;
    for (const check of checks) {
      if (skip !== null && sameTransitionCheck(check, skip)) {
        skip = null;
        continue;
      }
      const verdict = await verifyLiveTransition(state, check, signal);
      if (verdict.status !== "OPEN") {
        return {
          ok: false,
          reason: "invalidated",
          detail: `${verdict.status}: ${verdict.reasons[0]?.detail ?? "transition is not current"}`,
          failedCheck: check,
          failedStatus: verdict.status,
        };
      }
    }
    return { ok: true, reason: "", detail: "" };
  }

  function isUnitOrthogonal(dx: number, dz: number): boolean {
    return Math.abs(dx) + Math.abs(dz) === 1;
  }

  /**
   * The bounded cell set a one-step diagonal sweep needs: both side columns
   * at the crown (the pair's corner cells) and the destination column, each at
   * feet, head and support height. The body start is covered by the normal
   * radius-1 navigation sample.
   */
  function diagonalEvidenceCells(
    feet: MinecraftNavigationVec3,
    destination: MinecraftNavigationVec3
  ): readonly MinecraftNavigationVec3[] {
    const dx = Math.sign(destination.x - feet.x);
    const dz = Math.sign(destination.z - feet.z);
    const feetX = Math.floor(feet.x);
    const feetZ = Math.floor(feet.z);
    const feetY = Math.floor(feet.y + 0.15);
    const columns: readonly [number, number][] = [
      [feetX + dx, feetZ],
      [feetX, feetZ + dz],
      [Math.floor(destination.x), Math.floor(destination.z)],
    ];
    const cells = new Map<string, MinecraftNavigationVec3>();
    for (const [x, z] of columns) {
      // feet, body, head and the head-top layer cover fractional stances too.
      for (const y of [feetY - 1, feetY, feetY + 1, feetY + 2]) {
        const cell = vec(x, y, z);
        cells.set(`${x},${y},${z}`, cell);
      }
    }
    // Three columns times four layers dedupe to at most twelve cells; the
    // perception owner still enforces its own <=16 bound.
    return Object.freeze([...cells.values()]);
  }

  async function sampleDiagonalEvidence(
    state: RunState,
    feet: MinecraftNavigationVec3,
    destination: MinecraftNavigationVec3,
    signal: AbortSignal
  ): Promise<boolean> {
    if (signal.aborted) return false;
    const cells = diagonalEvidenceCells(feet, destination);
    let snapshot: MinecraftObservationSnapshot;
    try {
      // No additional proximity radius: the exact diagonal cells are the only
      // block observations this sample is meant to add.
      snapshot = body.captureSnapshot({ sampleCells: cells });
    } catch (error) {
      state.diagnostics.push(
        `diagonal evidence sample failed: ${String(error)}`
      );
      return false;
    }
    const summary = await ingest(state, snapshot);
    state.diagnostics.push(
      `sampled ${cells.length} cells around a short diagonal; changed=${summary?.changedCells ?? "unknown"}`
    );
    if (signal.aborted) return false;
    if (state.scope !== null && scopeChanged(state.scope)) return false;
    return (summary?.changedCells ?? 0) > 0;
  }

  /**
   * Replaces an adjacent same-height orthogonal walk pair with one verified
   * diagonal connection. The full diagonal sweep must be OPEN against current
   * evidence; otherwise the original pair is kept. Only the head pair of the
   * current suffix is considered, so the verification cost stays bounded. The
   * returned route is a new value; the caller commits it only after the
   * synthesis succeeds.
   */
  async function synthesizeDiagonalPrefix(
    state: RunState,
    route: RetainedRoute,
    feet: MinecraftNavigationVec3,
    transitions: readonly MinecraftRouteTransition[],
    corridor: ExploreCorridor | undefined,
    remainingDistance: number,
    signal: AbortSignal
  ): Promise<DiagonalSynthesis | null> {
    if (transitions.length < 2) return null;
    const first = transitions[0]!;
    const second = transitions[1]!;
    if (first.kind !== "walk" || second.kind !== "walk") return null;
    const a = transitionDelta(first);
    const b = transitionDelta(second);
    if (a === null || b === null) return null;
    if (Math.abs(a.dy) > 1e-9 || Math.abs(b.dy) > 1e-9) return null;
    if (!isUnitOrthogonal(a.dx, a.dz) || !isUnitOrthogonal(b.dx, b.dz)) {
      return null;
    }
    if (a.dx * b.dx !== 0 || a.dz * b.dz !== 0) return null;
    if (
      first.to.x !== second.from.x ||
      first.to.y !== second.from.y ||
      first.to.z !== second.from.z
    ) {
      return null;
    }
    const dx = a.dx + b.dx;
    const dz = a.dz + b.dz;
    if (Math.abs(dx) !== 1 || Math.abs(dz) !== 1) return null;
    if (state.failedTransitions.has(`${stanceCellKey(first.from)}->${stanceCellKey(second.to)}|walk`)) {
      return null;
    }
    // The stored transition keeps the route's integer-grid endpoints so its
    // delta stays integral. The live check and corridor use the re-anchored
    // sweep from the measured feet, exactly like `planSegment` will.
    const destination = vec(feet.x + dx, feet.y, feet.z + dz);
    const length = horizontalDistance(feet, destination);
    if (length > remainingDistance + 1e-9) return null;
    if (corridor !== undefined) {
      // The corridor is a convex strip; check the synthesized endpoint before
      // spending a live verification. Lateral, along and vertical limits match
      // the pre-dispatch guard.
      const projection = project(corridor.origin, corridor.bearing, destination);
      if (projection.lateral > corridor.maxLateral + 0.05) return null;
      if (projection.along > corridor.distance + EXPLORE_DISTANCE_TOLERANCE) return null;
      if (
        corridor.maxDescent !== null &&
        corridor.origin.y - destination.y > corridor.maxDescent
      ) {
        return null;
      }
      if (corridor.maxAscent !== null && destination.y - corridor.origin.y > corridor.maxAscent) {
        return null;
      }
    }
    const check: TransitionCheck = {
      kind: "walk",
      from: feet,
      to: destination,
    };
    let verdict = await verifyLiveTransition(state, check, signal, false);
    if (verdict.status !== "OPEN") {
      // Only a missing/stale/unknown evidence verdict can be improved by a
      // targeted sample. A known wall, pit or support gap falls straight back
      // to the orthogonal polyline.
      const evidenceGap =
        verdict.status === "STALE" || verdict.status === "UNKNOWN";
      if (!evidenceGap) return null;
      // A short diagonal may be missing side/corner evidence even though both
      // orthogonal ends are known. Sample the bounded sweep cells (at most 16)
      // and retry once, only when the ingest actually changed evidence.
      const sampled = await sampleDiagonalEvidence(
        state,
        feet,
        destination,
        signal
      );
      if (!sampled) return null;
      verdict = await verifyLiveTransition(state, check, signal, false);
      if (verdict.status !== "OPEN") return null;
    }
    const index = route.nextIndex;
    const synthetic: MinecraftRouteTransition = Object.freeze({
      kind: "walk",
      from: copyVec(first.from),
      to: copyVec(second.to),
      cost: length,
      hazards: Object.freeze([...first.hazards, ...second.hazards]),
    });
    const nextRoute: RetainedRoute = Object.freeze({
      transitions: Object.freeze([
        ...route.transitions.slice(0, index),
        synthetic,
        ...route.transitions.slice(index + 2),
      ]),
      nextIndex: index,
    });
    return Object.freeze({
      route: nextRoute,
      transitions: Object.freeze([
        synthetic,
        ...nextRoute.transitions.slice(index + 1),
      ]),
      check,
    });
  }

  /** A null result asks the loop to remeasure without recording a segment or action. */
  async function executePlan(
    state: RunState,
    plan: SegmentPlan,
    actual: MinecraftNavigationVec3,
    signal: AbortSignal,
    intent: FrozenTravelIntent | FrozenExploreIntent
  ): Promise<SegmentExecution | null> {
    const actionIds: string[] = [];
    const actionStatuses: string[] = [];
    const timeoutMs = Math.max(
      100,
      Math.min(state.limits.perSegmentTimeoutMs, scheduleRemaining(state))
    );
    let stopReason: string | null = null;
    let observedStopReason: string | null = null;
    let actionDispatched = false;
    let windowReached: number | null = null;
    let segmentExpectedTo = plan.expectedTo;
    let nextWindow:
      | (() => Promise<readonly MinecraftNavigationVec3[] | null>)
      | undefined;
    let rollingAbort: AbortController | null = null;
    let rollingTask: Promise<readonly MinecraftNavigationVec3[] | null> | null =
      null;
    // The provider updates this from an async context; reading through a call
    // prevents TypeScript from narrowing it to its synchronous value.
    const takeRollingTask = ():
      | Promise<readonly MinecraftNavigationVec3[] | null>
      | null => rollingTask;
    const suppliedWaypoints: MinecraftNavigationVec3[] = [];
    let staleRollingWindow = false;
    const actions: typeof body.actions & Pick<MinecraftActionPort, "jumpTo" | "climbSegment"> = body.actions;
    assertDispatchAllowed(state, signal);
    if (plan.kind === "walk") {
      const routeHasStepUp =
        continuousElevation &&
        (plan.hasStepUp === true ||
          (intent.allowedModes.includes("step") &&
            state.route !== null &&
            state.route.transitions
              .slice(state.route.nextIndex)
              .some((t) => t.kind === "step")));
      const routeHasStepDown = plan.hasStepDown === true ||
        (continuousElevation && intent.allowedModes.includes("drop") &&
          state.route !== null &&
          state.route.transitions
            .slice(state.route.nextIndex)
            .some((t) => t.kind === "drop" && Math.abs(t.to.y - t.from.y) <= MAX_WALK_STEP_HEIGHT));
      const allowRollingElevation = routeHasStepUp || routeHasStepDown;
      let waypoints = plan.waypoints;
      // Take a fresh stance after verification. A moving body can land or
      // slide while the route is being checked.
      {
        const settleDeadline = now() + Math.min(350, scheduleRemaining(state));
        for (let poll = 0; !signal.aborted; poll += 1) {
          const snap = body.captureSnapshot({});
          state.lastMeasure = measureOf(snap);
          const remaining = settleDeadline - now();
          if (
            (state.lastMeasure.onGround === true &&
              !isMeasuredOverOpenAir(state.lastMeasure.feet, snap)) ||
            poll === 7 ||
            remaining <= 0
          ) {
            break;
          }
          await sleep(Math.min(50, remaining), signal);
        }
        assertDispatchAllowed(state, signal);
      }
      const liveFeet = state.lastMeasure?.feet;
      if (liveFeet == null || state.lastMeasure?.onlineState !== "online") {
        throw new NavigationStop("unavailable", "measure_unavailable");
      }
      if (state.lastMeasure.onGround !== true) {
        throw new NavigationStop("blocked", "not_grounded");
      }
      if (waypoints !== undefined) {
        // Preserve the settled-waypoint tolerance unless the plan deliberately
        // starts with a shorter, verified centering step.
        const plannedFirstMinimum =
          horizontalDistance(actual, waypoints[0]!) < MIN_WALK_WAYPOINT_STEP
            ? MIN_SUBCELL_CENTERING_STEP
            : MIN_WALK_WAYPOINT_STEP;
        const first = waypoints.findIndex((waypoint, index) =>
          horizontalDistance(liveFeet, waypoint) >=
            (index === 0 ? plannedFirstMinimum : MIN_WALK_WAYPOINT_STEP) ||
          Math.abs(waypoint.y - liveFeet.y) > 0.15
        );
        const skipped = first < 0 ? waypoints.length : first;
        const verifiedFrom = waypoints[skipped - 1] ?? actual;
        actual = liveFeet;
        if (skipped > 0) {
          state.diagnostics.push(`settled feet already reached ${skipped} leading waypoint(s)`);
          advanceRetainedBy(state, Math.min(skipped, plan.transitions.length));
          if (first < 0) return null;
          waypoints = waypoints.slice(skipped);
          plan = {
            ...plan,
            cells: waypoints.length,
            transitions: plan.transitions.slice(skipped),
            waypoints,
          };
        }
        const transition = plan.transitions[0];
        if (
          transition !== undefined && (isSubCellCenteringWalk(transition) || isSubCellCenteringDrop(transition)) &&
          horizontalDistance(transition.from, liveFeet) > ROUTE_REANCHOR_HORIZONTAL
        ) {
          return invalidateWalkWindow(state, "body moved away from the planned cell centering stance");
        }
        // Flat windows share the action's start height, including extensions.
        // Elevation windows check the enabled directions on each individual leg.
        const invalidWaypointIndex = (
          from: MinecraftNavigationVec3,
          points: readonly MinecraftNavigationVec3[],
          firstMinimum = MIN_WALK_WAYPOINT_STEP
        ) =>
          points.findIndex((point, i) => {
            const previous = points[i - 1] ?? from;
            const dy = point.y - (allowRollingElevation ? previous.y : actual.y);
            const minimum = i === 0 ? firstMinimum : MIN_WALK_WAYPOINT_STEP;
            return !isWalkWaypointDistance(horizontalDistance(previous, point), minimum) ||
              dy > (routeHasStepUp ? MAX_WALK_STEP_HEIGHT : 0.15) ||
              dy < (routeHasStepDown ? -MAX_WALK_STEP_HEIGHT : -0.15);
          });
        const firstMinimum = skipped === 0 ? plannedFirstMinimum : MIN_WALK_WAYPOINT_STEP;
        const invalid = invalidWaypointIndex(liveFeet, waypoints, firstMinimum);
        if (invalid >= 0) {
          const from = waypoints[invalid - 1] ?? liveFeet;
          const to = waypoints[invalid]!;
          return invalidateWalkWindow(state,
            `stale walk waypoint ${invalid + 1} from settled stance: horizontal=${round2(horizontalDistance(from, to))}, dy=${round2(to.y - from.y)}`);
        }
        if (distance3d(verifiedFrom, liveFeet) > 0) {
          const targetWaypoint = waypoints[0]!;
          const perchedDrop =
            transition?.kind === "walk" &&
            liveFeet.y > targetWaypoint.y + FEET_CELL_SURFACE_TOLERANCE &&
            liveFeet.y - targetWaypoint.y <= MAX_WALK_STEP_HEIGHT;
          const elevation =
            transition?.kind === "step" || transition?.kind === "drop" || perchedDrop;
          const surfaceDelta = Math.abs(targetWaypoint.y - liveFeet.y);
          const surfaceStep =
            !elevation &&
            transition?.kind === "walk" &&
            surfaceDelta > 1e-6 &&
            surfaceDelta <= MAX_WALK_SURFACE_DELTA + 1e-6;
          const centeredTarget =
            transition !== undefined &&
            Math.abs(targetWaypoint.x - transition.to.x) <= 1e-6 &&
            Math.abs(targetWaypoint.z - transition.to.z) <= 1e-6;
          const plannedFrom =
            !perchedDrop && (elevation || surfaceStep) && transition !== undefined
              ? centeredTarget
                ? transition.from
                : verifiedFrom
              : undefined;
          const verdict = await verifyLiveTransition(state, {
            kind: perchedDrop ? "drop" : elevation ? transition.kind : "walk",
            from: liveFeet,
            to: targetWaypoint,
            ...(plannedFrom === undefined ? {} : { plannedFrom }),
          }, signal);
          assertDispatchAllowed(state, signal);
          if (verdict.status !== "OPEN") {
            return invalidateWalkWindow(state, `walk from settled feet could not be verified: ${verdict.status}`);
          }
          state.lastMeasure = measureOf(body.captureSnapshot({}));
          assertDispatchAllowed(state, signal);
          if (state.lastMeasure.feet === null || state.lastMeasure.onlineState !== "online") {
            throw new NavigationStop("unavailable", "measure_unavailable");
          }
          actual = state.lastMeasure.feet;
          if (
            state.lastMeasure.onGround !== true ||
            distance3d(liveFeet, actual) > 0.05 ||
            invalidWaypointIndex(actual, waypoints, firstMinimum) >= 0
          ) {
            return invalidateWalkWindow(state, "body moved while verifying the settled walk");
          }
        }
        const planDistance = walkWindowDistance(actual, waypoints);
        if (state.used.distance + planDistance > state.limits.maxDistance + 1e-9) {
          return invalidateWalkWindow(state, "walk window from settled feet exceeds the remaining distance");
        }
        suppliedWaypoints.push(...waypoints);
        const routeAtPlan = state.route;
        const planStart = routeAtPlan?.nextIndex ?? 0;
        const planEnd = planStart + plan.cells;
        const planLast = plan.transitions[plan.transitions.length - 1];
        const routeLast = routeAtPlan?.transitions[planEnd - 1];
        if (
          routeAtPlan !== null &&
          planLast !== undefined &&
          routeLast !== undefined &&
          planLast.kind === routeLast.kind &&
          horizontalDistance(planLast.to, routeLast.to) <= 1e-6 &&
          Math.abs(planLast.to.y - routeLast.to.y) <= 1e-6 &&
          planEnd < routeAtPlan.transitions.length
        ) {
          let cursor = planEnd;
          let rollingDistance = planDistance;
          let chainEnd = plan.expectedTo;
          const abort = new AbortController();
          rollingAbort = abort;
          const rollingSignal = AbortSignal.any([signal, abort.signal]);
          const planNextWindow = async (): Promise<
            readonly MinecraftNavigationVec3[] | null
          > => {
            if (rollingSignal.aborted) return null;
            if (!intent.allowedModes.includes("walk")) return null;
            const identity = body.readEnvironmentIdentity();
            if (
              state.scope !== null &&
              (identity.dimension !== state.scope.dimension ||
                identity.sourceEpoch !== state.scope.sourceEpoch ||
                identity.environmentRevision !== state.scope.environmentRevision)
            ) {
              return null;
            }
            const route = state.route;
            if (route !== routeAtPlan || cursor >= route.transitions.length) {
              return null;
            }
            const budget =
              state.limits.maxDistance - state.used.distance - rollingDistance;
            if (budget <= 0) return null;
            const first = route.transitions[cursor];
            const firstAllowed =
              first !== undefined &&
              (first.kind === "walk" ||
                (routeHasStepUp && first.kind === "step") ||
                (routeHasStepDown &&
                  first.kind === "drop" &&
                  Math.abs(first.to.y - first.from.y) <= MAX_WALK_STEP_HEIGHT));
            if (
              !firstAllowed ||
              // The plan is re-anchored at the measured feet, so the next
              // route cell may sit within the re-anchor band rather than
              // exactly at the planned endpoint. Later windows chain from
              // the previous window's planned end.
              horizontalDistance(first.from, chainEnd) >
                ROUTE_REANCHOR_HORIZONTAL ||
              Math.abs(first.from.y - chainEnd.y) > 0.15
            ) {
              return null;
            }
            if (state.used.verifications >= state.limits.maxVerifications) {
              return null;
            }
            const window = planWalkWindow(
              { transitions: route.transitions.slice(cursor) },
              chainEnd,
              Math.min(budget, MAX_SEGMENT_DISTANCE),
              MAX_WALK_WINDOW_CELLS,
              ...(allowRollingElevation
                ? [
                    {
                      allowElevationSteps: true,
                      allowDropSteps: intent.allowedModes.includes("drop"),
                    },
                  ]
                : [])
            );
            const waypoints = window?.waypoints;
            if (
              !isWalkWaypointDistance(horizontalDistance(first.from, first.to), MIN_WALK_WAYPOINT_STEP) ||
              (waypoints !== undefined && invalidWaypointIndex(chainEnd, waypoints) >= 0)
            ) {
              staleRollingWindow = true;
              return null;
            }
            if (window === null || waypoints === undefined) return null;
            if (window.hasStepUp && !routeHasStepUp) return null;
            if (window.hasStepDown && !routeHasStepDown) return null;
            if (intent.kind === "explore") {
              const violation = explorePlanViolation(intent, window);
              if (violation !== null) {
                state.diagnostics.push(
                  `rolling window left the explore corridor: ${violation}`
                );
                return null;
              }
            }
            let verdict: { readonly ok: boolean; readonly detail: string };
            try {
              verdict = await verifyPlan(
                state,
                window,
                chainEnd,
                rollingSignal
              );
            } catch (error) {
              if (!rollingSignal.aborted) {
                state.diagnostics.push(
                  `rolling window verification failed: ${String(error)}`
                );
              }
              return null;
            }
            if (!verdict.ok) {
              state.diagnostics.push(
                `rolling window invalidated: ${verdict.detail}`
              );
              return null;
            }
            suppliedWaypoints.push(...waypoints);
            cursor += window.cells;
            rollingDistance += walkWindowDistance(chainEnd, waypoints);
            chainEnd = window.expectedTo;
            return waypoints;
          };
          nextWindow = () => {
            const task = planNextWindow();
            rollingTask = task;
            return task;
          };
        }
      }
      let action: MinecraftActionResult;
      if (state.used.actions + 1 > state.limits.maxActions) {
        throw new NavigationStop("budget", "maxActions");
      }
      if (waypoints !== undefined) {
        const remainingMs = Math.min(timeoutMs, Math.floor(scheduleRemaining(state)));
        const actionTimeoutMs = Math.max(100, Math.min(remainingMs, 15_000));
        // Reserve 1000ms for control release, landing settle, and readback when
        // the available window is >= 2000ms so soft window expiry reports time_limit
        // instead of racing execution.deadline (timeout).
        const actionMaxDurationMs = Math.max(
          100,
          Math.min(
            actionTimeoutMs >= 2_000 ? actionTimeoutMs - 1_000 : actionTimeoutMs,
            5_000
          )
        );
        try {
          action = await body.actions.walkWaypoints({
            waypoints,
            ...(routeHasStepUp ? { allowStepUp: true } : {}),
            ...(routeHasStepDown ? { allowStepDown: true } : {}),
            maxDurationMs: actionMaxDurationMs,
            timeoutMs: actionTimeoutMs,
            signal,
            ...(nextWindow === undefined ? {} : { nextWindow }),
          });
        } finally {
          // Stop an in-flight preparation before the next segment reads or
          // mutates the shared budget/diagnostics, including when the action
          // throws.
          rollingAbort?.abort();
          const task = takeRollingTask();
          if (task !== null) await task.catch(() => null);
        }
        // Only measured progress advances the cursor; an executor that omits
        // `waypointProgress` is treated as having crossed no checkpoint. A
        // rolling action may report checkpoints from appended windows.
        windowReached = Math.max(
          0,
          Math.min(suppliedWaypoints.length, action.waypointProgress?.reached ?? 0)
        );
      } else {
        // planSegment is the only producer of a direction-bearing walk plan
        // without waypoints; planWalkWindow always sets waypoints.
        const lastTransition = plan.transitions[plan.transitions.length - 1];
        const projectedX = liveFeet.x + plan.delta.x * plan.cells;
        const projectedZ = liveFeet.z + plan.delta.z * plan.cells;
        const leavesTargetCell =
          lastTransition !== undefined &&
          (Math.floor(projectedX) !== Math.floor(lastTransition.to.x) ||
            Math.floor(projectedZ) !== Math.floor(lastTransition.to.z));
        if (distance3d(actual, liveFeet) > 0.05 || leavesTargetCell) {
          return invalidateWalkWindow(
            state,
            leavesTargetCell
              ? "body moved before move_step so the relative step would leave the planned target cell"
              : "body moved while verifying the settled walk"
          );
        }
        actual = liveFeet;
        segmentExpectedTo = vec(projectedX, liveFeet.y, projectedZ);
        const direction = plan.direction!;
        const diagonal = plan.delta.x !== 0 && plan.delta.z !== 0;
        const remainingMs = Math.min(timeoutMs, scheduleRemaining(state));
        action = await body.actions.moveStep({
          direction,
          distance: plan.cells * (diagonal ? Math.SQRT2 : 1),
          maxDurationMs: Math.max(100, Math.min(remainingMs, 5_000)),
          timeoutMs: Math.max(100, Math.min(remainingMs, 8_000)),
          signal,
        });
      }
      actionDispatched = true;
      lockUnresolved(action);
      charge(state, { actions: 1 });
      state.actions.push(action);
      actionIds.push(action.actionId);
      actionStatuses.push(action.status);
      observedStopReason = action.stopReason;
      if (
        action.stopReason === "shutdown" ||
        action.stopReason === "connection_lost" ||
        action.stopReason === "environment_changed"
      ) {
        // A connection/environment cause is more specific than the generic
        // cancelled status the primitive reports for a zero-displacement stop.
        stopReason = action.stopReason;
      } else if (action.status === "unknown") {
        stopReason = "action_unknown";
      } else if (action.stopReason === "timeout") {
        // A zero-displacement deadline can carry the generic cancelled status.
        stopReason = "timeout";
      } else if (action.status === "cancelled") {
        stopReason = "cancelled";
      } else if (
        action.stopReason === "blocked" ||
        action.stopReason === "hazard" ||
        action.stopReason === "edge" ||
        action.stopReason === "terrain_unknown" ||
        action.stopReason === "landing_unconfirmed"
      ) {
        // Classify terrain/edge/blockage stops before generic action_failed so
        // the coordinator can replan around newly-observed obstacles instead of
        // aborting immediately on a zero-progress failed receipt.
        stopReason = "blocked";
      } else if (action.stopReason === "not_grounded") {
        stopReason = "not_grounded";
      } else if (action.stopReason === "lateral_deviation") {
        stopReason = "deviation";
      } else if (action.stopReason === "position_unreadable") {
        stopReason = "measure_unavailable";
      } else if (action.stopReason === "aborted") {
        stopReason = "cancelled";
      } else if (action.status === "rejected" || action.status === "failed") {
        stopReason = "action_failed";
      }
      if (stopReason !== null && state.lastStopDetail === null) {
        const detail =
          typeof action.summary === "string" && action.summary.length > 0
            ? action.summary
            : action.stopReason;
        if (detail !== null && detail.length > 0) {
          state.lastStopDetail = detail;
        }
      }
    } else if (plan.kind === "ladder") {
      if (!intent.allowedModes.includes("ladder")) {
        throw new NavigationStop("blocked", "disallowed_mode:ladder");
      }
      if (typeof actions.climbSegment !== "function") {
        state.lastStopDetail =
          "route requires climbing a ladder/vine/scaffolding, but the body executor does not provide climbSegment";
        throw new NavigationStop("blocked", "unsupported_segment:ladder_executor_unavailable");
      }
      if (state.used.actions + 1 > state.limits.maxActions) {
        throw new NavigationStop("budget", "maxActions");
      }
      const climb = await actions.climbSegment({
        target: plan.expectedTo,
        ...(plan.waypoints === undefined ? {} : { waypoints: plan.waypoints }),
        timeoutMs: Math.max(100, Math.min(timeoutMs, 15_000)),
        signal,
      });
      actionDispatched = true;
      lockUnresolved(climb);
      charge(state, { actions: 1 });
      state.actions.push(climb);
      actionIds.push(climb.actionId);
      actionStatuses.push(climb.status);
      observedStopReason = climb.stopReason;
      if (
        climb.stopReason === "shutdown" ||
        climb.stopReason === "connection_lost" ||
        climb.stopReason === "environment_changed"
      ) {
        stopReason = climb.stopReason;
      } else if (climb.status === "unknown") {
        stopReason = "action_unknown";
      } else if (
        climb.stopReason === "climbable_missing" ||
        climb.stopReason === "not_climbable" ||
        climb.stopReason === "blocked"
      ) {
        stopReason = "blocked";
      } else if (
        climb.stopReason === "deviation" ||
        climb.stopReason === "landing_unconfirmed" ||
        climb.stopReason === "timeout"
      ) {
        stopReason = climb.stopReason;
      } else if (climb.status === "cancelled" || climb.stopReason === "aborted") {
        stopReason = "cancelled";
      } else if (climb.status === "rejected" || climb.status === "failed") {
        stopReason = "action_failed";
      }
      if (stopReason !== null && state.lastStopDetail === null) {
        const detail =
          typeof climb.summary === "string" && climb.summary.length > 0
            ? climb.summary
            : climb.stopReason;
        if (detail !== null && detail.length > 0) {
          state.lastStopDetail = detail;
        }
      }
    } else if ((plan.kind === "jump" || plan.kind === "step" || plan.kind === "drop") && typeof actions.jumpTo === "function") {
      if (state.used.actions + 1 > state.limits.maxActions) {
        throw new NavigationStop("budget", "maxActions");
      }
      const jump = await actions.jumpTo({
        target: plan.expectedTo,
        kind: plan.kind,
        timeoutMs: Math.max(100, Math.min(timeoutMs, 15_000)),
        signal,
      });
      actionDispatched = true;
      lockUnresolved(jump);
      charge(state, { actions: 1 });
      state.actions.push(jump);
      actionIds.push(jump.actionId);
      actionStatuses.push(jump.status);
      observedStopReason = jump.stopReason;
      if (jump.stopReason === "connection_lost" || jump.stopReason === "environment_changed") {
        stopReason = jump.stopReason;
      } else if (jump.status === "unknown") {
        stopReason = "action_unknown";
      } else if (
        jump.stopReason === "blocked" || jump.stopReason === "deviation" ||
        jump.stopReason === "not_grounded" || jump.stopReason === "landing_unconfirmed" ||
        jump.stopReason === "timeout"
      ) {
        stopReason = jump.stopReason;
      } else if (jump.status === "cancelled" || jump.stopReason === "aborted") {
        stopReason = "cancelled";
      } else if (jump.status === "rejected" || jump.status === "failed") {
        stopReason = "action_failed";
      }
      if (stopReason !== null && state.lastStopDetail === null) {
        const detail =
          typeof jump.summary === "string" && jump.summary.length > 0
            ? jump.summary
            : jump.stopReason;
        if (detail !== null && detail.length > 0) {
          state.lastStopDetail = detail;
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
        timeoutMs: Math.max(100, Math.min(timeoutMs, 8_000)),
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
                ? 480
                : 250,
          timeoutMs: Math.max(100, Math.min(timeoutMs, 15_000)),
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
      measured = await measureAfterMovement(
        state,
        signal,
        plan.kind === "walk" ? undefined : plan.expectedTo,
        plan.kind === "ladder" && stopReason === null
      );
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
          } else if (windowReached !== null) {
            // A rolling window may end beyond the plan; the expected stance
            // is then the last reached checkpoint of the appended windows.
            const rolledEnd =
              windowReached > plan.cells
                ? suppliedWaypoints[windowReached - 1]
                : plan.expectedTo;
            if (rolledEnd !== undefined) segmentExpectedTo = rolledEnd;
            deviation = distance3d(feet, segmentExpectedTo);
            if (
              stopReason === null &&
              windowReached === 0 &&
              (moved ?? 0) < 0.05
            ) {
              stopReason = "no_progress";
            }
            // A partial window that reached at least one checkpoint is a
            // bounded continuation, not a deviation to the window end.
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
        } else if (plan.kind === "ladder") {
          deviation = distance3d(feet, plan.expectedTo);
          if (stopReason === null) {
            const climbReached =
              horizontalDistance(feet, plan.expectedTo) <= 0.65 &&
              Math.abs(feet.y - plan.expectedTo.y) <= 0.6;
            const supported =
              measured.measure.onGround === true ||
              isMeasuredOnClimbable(feet) ||
              (typeof body.readBlocks !== "function" && actionStatuses[0] === "completed");
            if (!supported) {
              stopReason = "landing_unconfirmed";
            } else if (!climbReached) {
              stopReason = "deviation";
            }
          }
        } else if (stopReason === null) {
          deviation = distance3d(feet, plan.expectedTo);
          if (measured.measure.onGround !== true) {
            // An airborne body has not landed; a positional miss is not a
            // deviation yet, and progress must not advance.
            stopReason = "landing_unconfirmed";
          } else if (!landingReached(feet, plan.expectedTo)) {
            stopReason = "deviation";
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
          if (state.lastMeasure !== null) {
            recordCorridorTransition(state, intent, state.lastMeasure);
          }
          const crossedWaypoints =
            windowReached !== null && windowReached > 0
              ? suppliedWaypoints.slice(0, windowReached)
              : undefined;
          recordCorridorTransition(state, intent, measured.measure, crossedWaypoints);
        }
        ingestSummary = await ingest(state, measured.snapshot);
        state.lastMeasure = measured.measure;
      }
    }

    const firstTransition = plan.transitions[0];
    if (firstTransition !== undefined && (isSubCellCenteringWalk(firstTransition) || isSubCellCenteringDrop(firstTransition))) {
      const centeringCompleted = windowReached !== null ? windowReached > 0 : stopReason === null;
      if (centeringCompleted && measured?.measure.feet != null) {
        const targetKey = stanceCellKey(firstTransition.to);
        const startKey = stanceCellKey(actual);
        const landedKey = stanceCellKey(measured.measure.feet);
        recordCellCenteringAttempt(state, targetKey);
        if (startKey !== targetKey) {
          recordCellCenteringAttempt(state, startKey);
        }
        if (
          !isOffCellCenter(measured.measure.feet) &&
          landedKey !== targetKey &&
          landedKey !== startKey
        ) {
          recordCellCenteringAttempt(state, landedKey);
        }
        state.diagnostics.push(`centered in cell ${formatCell(firstTransition.to)} from offset ${round2(horizontalDistance(actual, firstTransition.to))}`);
      } else if (stopReason !== null) {
        state.diagnostics.push(`cell centering stopped (${stopReason})`);
      }
    }
    if (actionDispatched && moved === null) {
      state.displacementUnknown = true;
    }
    let chargedDistance: number | null = moved;
    if (plan.kind === "ladder" && measured?.measure.feet != null) {
      chargedDistance = distance3d(actual, measured.measure.feet);
    } else if (windowReached !== null) {
      // The distance budget counts the path actually walked through reached
      // checkpoints, not the smaller straight-line displacement. A rolling
      // action may also have crossed appended windows.
      const traversed = walkWindowDistance(actual, suppliedWaypoints.slice(0, windowReached));
      chargedDistance = Math.max(traversed, moved ?? 0);
    }
    charge(
      state,
      chargedDistance === null
        ? { segments: 1 }
        : { segments: 1, distance: chargedDistance }
    );
    // Any measured upward movement (step, ladder, swim) or a non-edit walk of
    // at least 2.5m carries the body out of the shaft, so old descent footholds
    // and the last edit sign stop applying. Edit-assist centering runs with
    // `editAssistActive`, so it never clears.
    const measuredFeetY = measured?.measure.feet?.y ?? null;
    if (!state.editAssistActive && moved !== null && moved >= 1.75) {
      state.consecutiveSolidRockDigSteps = 0;
    }
    if (
      shouldClearDescentTrail({
        editAssistActive: state.editAssistActive,
        movedHorizontal: moved,
        fromY: actual.y,
        toY: measuredFeetY,
      })
    ) {
      state.descentTrail = [];
      state.previousStepDy = 0;
    } else if (
      !state.editAssistActive &&
      measured?.measure.onGround === true &&
      measuredFeetY !== null &&
      measuredFeetY < actual.y - 0.5
    ) {
      // Record walked grounded drops into the descent trail so an existing
      // staircase tread just stepped down from is not undercut by a later edit.
      state.descentTrail = recordDescentStep(state.descentTrail, actual, -1);
    }
    const receipt: MinecraftNavigationSegmentReceipt = Object.freeze({
      index: state.segments.length,
      kind: plan.kind,
      from: copyVec(actual),
      expectedTo: copyVec(segmentExpectedTo),
      measuredTo: measured?.measure.feet ?? null,
      actionIds: Object.freeze(actionIds),
      actionStatuses: Object.freeze(actionStatuses),
      movedHorizontal: moved === null ? null : round2(moved),
      deviation: deviation === null ? null : round2(deviation),
      stopReason: stopReason ?? observedStopReason,
      ingest: ingestSummary,
    });
    state.segments.push(receipt);
    if (measured?.measure.feet != null) {
      if (windowReached !== null && windowReached > 0) {
        let prevY = actual.y;
        for (let i = 0; i < windowReached; i += 1) {
          const nextY = suppliedWaypoints[i]!.y;
          const dropHeight = prevY - nextY;
          if (dropHeight >= 1.75) {
            state.oneWayDrops += 1;
            state.maxOneWayDrop = Math.max(state.maxOneWayDrop, Math.round(dropHeight));
          }
          prevY = nextY;
        }
      } else if (
        windowReached === null &&
        measured.measure.onGround === true &&
        actual.y - measured.measure.feet.y >= 1.75
      ) {
        const dropHeight = actual.y - measured.measure.feet.y;
        state.oneWayDrops += 1;
        state.maxOneWayDrop = Math.max(state.maxOneWayDrop, Math.round(dropHeight));
      }
    }
    state.staleWalkRetry = null;
    if (staleRollingWindow) invalidateWalkWindow(state, "rolling walk window no longer fits its endpoint");
    let failedTransitionKey: string | null = null;
    const measuredFeet = measured?.measure.feet;
    const transientNonPhysicalStop =
      observedStopReason === "terrain_unknown" ||
      observedStopReason === "landing_unconfirmed";
    if (
      (stopReason === "blocked" || stopReason === "deviation") &&
      !transientNonPhysicalStop &&
      measuredFeet != null
    ) {
      const transition = plan.transitions[windowReached ?? 0];
      if (transition !== undefined && stanceCellKey(measuredFeet) !== stanceCellKey(transition.to)) {
        const { from, to, kind } = transition;
        failedTransitionKey = `${stanceCellKey(from)}->${stanceCellKey(to)}|${kind}`;
        state.failedTransitions.set(failedTransitionKey, {
          fromCell: from, toCell: to, kind,
        });
        if (state.failedTransitions.size > MAX_FAILED_TRANSITIONS) {
          state.failedTransitions.delete(state.failedTransitions.keys().next().value!);
        }
      }
    }
    return Object.freeze({
      stopReason,
      failedTransitionKey,
      measure: measured?.measure ?? null,
      snapshot: measured?.snapshot ?? null,
      receipt,
      progress:
        windowReached === null
          ? null
          : Object.freeze({
              reached: windowReached,
              total: Math.max(plan.cells, windowReached),
            }),
    });
  }

  function withStandingTarget(intent: FrozenTravelIntent, standingTarget: MinecraftNavigationVec3 | null): FrozenTravelIntent {
    return standingTarget === null ? intent : { ...intent, target: { ...intent.target, position: standingTarget } };
  }

  function arrivalSatisfied(
    intent: FrozenTravelIntent,
    measure: MinecraftNavigationMeasure
  ): boolean {
    const feet = measure.feet;
    if (
      feet === null ||
      (measure.onGround !== true &&
        !(intent.allowedModes.includes("ladder") && isMeasuredOnClimbable(feet)))
    ) {
      return false;
    }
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
        if (intent.target.kind === "cell" && intent.arrival.metric !== "horizontal" &&
            needsCellSurfaceMatch(feet, target, intent.arrival.radius)) {
          return false;
        }
        if (intent.target.kind === "feet" && intent.arrival.metric !== "horizontal" &&
            Math.abs(feet.y - target.y) > Math.max(FEET_CELL_SURFACE_TOLERANCE, intent.arrival.radius) + 1e-6) {
          return false;
        }
        return travelRemaining(intent, feet) <= intent.arrival.radius;
      case "reach-block": {
        const radius = intent.arrival.radius ?? DEFAULT_REACH_RADIUS;
        const center = vec(target.x + 0.5, target.y + 0.5, target.z + 0.5);
        const eye = measure.eye ?? vec(feet.x, feet.y + PLAYER_EYE_HEIGHT, feet.z);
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
      if (intent.target.kind === "feet" && intent.arrival.radius < FEET_CELL_ALIGNMENT_RADIUS) {
        return intent.arrival.metric === "horizontal" ? horizontalDistance(feet, target) : distance3d(feet, target);
      }
      return arrivalDistance(
        intent.target.kind === "cell"
          ? vec(target.x + 0.5, target.y, target.z + 0.5)
          : target,
        intent.arrival.metric ?? "3d",
        feet
      );
    }
    if (intent.arrival.kind === "reach-block") {
      const eye = vec(feet.x, feet.y + PLAYER_EYE_HEIGHT, feet.z);
      return Math.max(
        0,
        distance3d(eye, vec(target.x + 0.5, target.y + 0.5, target.z + 0.5)) -
          (intent.arrival.radius ?? DEFAULT_REACH_RADIUS)
      );
    }
    return distance3d(feet, target);
  }

  function travelSearchTarget(
    state: RunState,
    intent: FrozenTravelIntent,
    feet: MinecraftNavigationVec3
  ): {
    target: MinecraftNavigationVec3;
    arrival: RouteSearchArrival;
    goalMetric: "3d" | "horizontal";
  } {
    const target = intent.target.position;
    if (intent.arrival.kind === "reach-block") {
      // Shift target Y by -PLAYER_EYE_HEIGHT so 3D distance from a candidate feet
      // stance equals exact 3D reach distance from the body's eye to the block
      // center. Slightly tighten radius so the found stance satisfies arrival.
      const reachRadius = intent.arrival.radius ?? DEFAULT_REACH_RADIUS;
      return {
        target: vec(
          target.x + 0.5,
          target.y + 0.5 - PLAYER_EYE_HEIGHT,
          target.z + 0.5
        ),
        arrival: {
          kind: "near",
          radius: Math.max(0.5, reachRadius - 0.1),
          coordinates: "continuous",
        },
        goalMetric: "3d",
      };
    }
    if (intent.target.kind === "cell") {
      return {
        target: cellTargetStance(
          { x: target.x, z: target.z, footY: target.y },
          feet,
          { alignToCenter: Math.abs(target.y - feet.y) >= 4 &&
              intent.allowedModes.includes("walk") && canCalibrateTravelSearch(state, feet) }
        ),
        arrival:
          intent.arrival.kind === "near"
            ? {
                kind: "near",
                radius: intent.arrival.radius,
                coordinates: "cell",
              }
            : { kind: "exact", coordinates: "cell" },
        goalMetric: intent.arrival.kind === "near" ? (intent.arrival.metric ?? "3d") : "3d",
      };
    }
    const fractionalExactFeet =
      intent.arrival.kind === "exact" &&
      intent.allowedModes.includes("walk") &&
      (!isIntegralOffset(target.x, feet.x) || !isIntegralOffset(target.z, feet.z));
    return {
      target: copyVec(target),
      arrival:
        intent.arrival.kind === "near"
          ? {
              kind: "near",
              radius: intent.arrival.radius,
              coordinates: intent.arrival.radius < FEET_CELL_ALIGNMENT_RADIUS ? "continuous" : "cell",
            }
          : fractionalExactFeet
            ? {
                kind: "near",
                radius: 0.75,
                coordinates: "continuous",
              }
            : { kind: "exact" },
      goalMetric: intent.arrival.kind === "near" ? (intent.arrival.metric ?? "3d") : "3d",
    };
  }

  /** Read the nominal body and every candidate from one live capture, retaining unknown cells as gaps. */
  function observeStandingTarget(
    targetPosition: MinecraftNavigationVec3,
    targetKind: "feet" | "cell",
    startFeet?: MinecraftNavigationVec3,
    candidates: readonly MinecraftNavigationVec3[] = []
  ) {
    const tx = Math.floor(targetPosition.x);
    const ty = Math.floor(targetPosition.y);
    const tz = Math.floor(targetPosition.z);
    const stance = targetKind === "feet" ? targetPosition : vec(tx + 0.5, targetPosition.y, tz + 0.5);
    const columns = standingFootprintCells(stance);
    const bodyTop = Math.ceil(stance.y + 1.8 - 1e-6) - 1;
    const floors = columns.map(({ x, z }) => vec(x, ty - 1, z));
    const bodyCells = columns.flatMap(({ x, z }) =>
      Array.from({ length: bodyTop - ty + 1 }, (_, i) => vec(x, ty + i, z))
    );
    const startHead = startFeet !== undefined && ty > Math.floor(startFeet.y)
      ? vec(Math.floor(startFeet.x), Math.floor(startFeet.y) + 2, Math.floor(startFeet.z))
      : null;
    const cells = [
      ...bodyCells, ...floors,
      ...columns.map(({ x, z }) => vec(x, ty + 2, z)),
      ...candidates.flatMap(({ x, y, z }) =>
        [-1, 0, 1].map(dy => vec(Math.floor(x), Math.floor(y) + dy, Math.floor(z)))
      ),
    ];
    const targetCells = new Map(cells.map(cell => [formatCell(cell), cell]));
    const startHeadKey = startHead === null ? null : formatCell(startHead);
    const sampleCells = [...targetCells.values()];
    if (startHead !== null && !targetCells.has(formatCell(startHead))) sampleCells.push(startHead);
    const snapshots: MinecraftObservationSnapshot[] = [];
    for (let offset = 0; offset < sampleCells.length; offset += STANDING_TARGET_CAPTURE_CHUNK) {
      try {
        snapshots.push(body.captureSnapshot(
          standingTargetSnapshotOptions(sampleCells.slice(offset, offset + STANDING_TARGET_CAPTURE_CHUNK))
        ));
      } catch {
        return null;
      }
    }
    const blocks = new Map<string, { name: string; liquid: boolean; shape: CollisionShape }>();
    const unresolvedShapes = new Map<string, string>();
    for (const snapshot of snapshots) {
      for (const observation of snapshot.observations) {
        if (observation.status !== "observed" || observation.subject.kind !== "block" ||
            (observation.origin !== "local_sensor" && observation.origin !== "current_view")) continue;
        const cell = observation.subject.position;
        const key = formatCell(cell);
        if (!targetCells.has(key) && key !== startHeadKey) continue;
        const sample = blockStateOfSample(observation, cell);
        if (sample === null) continue;
        const liquid = FLUID_BLOCKS.has(sample.state.name.replace(/^minecraft:/, "")) ||
          sample.state.properties.waterlogged === "true";
        if (!sample.stateComplete && !liquid) {
          unresolvedShapes.set(key, sample.state.name);
          continue;
        }
        const resolution = minecraftCollisionShapeProvider.resolve(sample.state, cell, {
          cell: (x, y, z) => ({ pos: { x, y, z }, kind: "unobserved" }),
        });
        if (resolution.kind === "shape") {
          blocks.set(key, { name: sample.state.name, liquid, shape: resolution.shape });
        } else {
          unresolvedShapes.set(key, sample.state.name);
        }
      }
    }

    function intersectsFootprint(
      feet: MinecraftNavigationVec3,
      cell: MinecraftNavigationVec3,
      box: { minX: number; maxX: number; minZ: number; maxZ: number }
    ) {
      return cell.x + box.maxX > feet.x - 0.3 + 1e-6 && cell.x + box.minX < feet.x + 0.3 - 1e-6 &&
        cell.z + box.maxZ > feet.z - 0.3 + 1e-6 && cell.z + box.minZ < feet.z + 0.3 - 1e-6;
    }

    function obstructs(feet: MinecraftNavigationVec3, cell: MinecraftNavigationVec3, verticalTolerance = 0) {
      const block = blocks.get(formatCell(cell));
      return block?.liquid || block?.shape.boxes.some(box =>
        cell.y + box.maxY > feet.y + verticalTolerance + 1e-6 &&
        cell.y + box.minY < feet.y + 1.8 - verticalTolerance - 1e-6 && intersectsFootprint(feet, cell, box)
      );
    }

    function supports(feet: MinecraftNavigationVec3, cell: MinecraftNavigationVec3, verticalTolerance = 0) {
      const block = blocks.get(formatCell(cell));
      return block !== undefined && !block.liquid && block.shape.supportFaces.some(face =>
        Math.abs(cell.y + face.top - feet.y) <= verticalTolerance + 1e-6 && intersectsFootprint(feet, cell, face)
      );
    }

    function standingClear(feet: MinecraftNavigationVec3) {
      const minY = Math.floor(feet.y + 1e-6);
      const maxY = Math.ceil(feet.y + 1.8 - 1e-6) - 1;
      return standingFootprintCells(feet).every(({ x, z }) =>
        !obstructs(feet, vec(x, minY - 1, z)) &&
        Array.from({ length: maxY - minY + 1 }, (_, i) => vec(x, minY + i, z))
          .every(cell => blocks.has(formatCell(cell)) && !obstructs(feet, cell))
      );
    }

    function surfaceAt(feet: MinecraftNavigationVec3, verticalRange: number) {
      const y = Math.floor(feet.y);
      const heights = [-1, 0, 1].flatMap(dy => {
        const cell = vec(tx, y + dy, tz);
        const block = blocks.get(formatCell(cell));
        return block === undefined || block.liquid ? [] : block.shape.supportFaces.flatMap(face => {
          const height = cell.y + face.top;
          const delta = Math.abs(height - feet.y);
          const insideCell = targetKind === "cell" && dy === 0;
          const resolvesSurface = face.top < 1
            ? insideCell || delta <= verticalRange
            : insideCell && block.shape.boxes.length > 1;
          return (delta <= 1e-6 || resolvesSurface) &&
            intersectsFootprint(feet, cell, face) ? [height] : [];
        });
      });
      heights.sort((a, b) => Math.abs(a - feet.y) - Math.abs(b - feet.y));
      return heights.map(height => vec(feet.x, height, feet.z)).find(standingClear);
    }

    function recessedFloorSupported(feet: MinecraftNavigationVec3, cell: MinecraftNavigationVec3) {
      const block = blocks.get(formatCell(cell));
      return block !== undefined && !block.liquid && block.shape.supportFaces.some(face => {
        const top = cell.y + face.top;
        return top < feet.y && top >= feet.y - FEET_CELL_SURFACE_TOLERANCE - 1e-6 &&
          intersectsFootprint(feet, cell, face) && standingClear(vec(feet.x, top, feet.z));
      });
    }

    function standableAt(feet: MinecraftNavigationVec3) {
      const x = Math.floor(feet.x);
      const y = Math.floor(feet.y);
      const z = Math.floor(feet.z);
      const floor = vec(x, y - 1, z);
      const foot = vec(x, y, z);
      const head = vec(x, y + 1, z);
      if (![floor, foot, head].every(cell => blocks.has(formatCell(cell)))) return null;
      if ((supports(feet, floor) || supports(feet, foot)) && standingClear(feet)) return true;
      // A slab, projecting support, or recessed full surface (e.g. farmland/soul_sand) may admit fractional feet.
      const raisedSurface = [floor, foot].some(cell => blocks.get(formatCell(cell))!.shape.supportFaces.some(face =>
        cell.y + face.top > feet.y && cell.y + face.top < feet.y + 1 && intersectsFootprint(feet, cell, face)
      ));
      return raisedSurface || recessedFloorSupported(feet, floor) ? null : false;
    }

    const hasTargetObservations = [...blocks.keys(), ...unresolvedShapes.keys()].some(key => targetCells.has(key));

    function diagnose(reportUnobserved: boolean, requireComplete: boolean, centered = false) {
      const activeStance = centered ? vec(tx + 0.5, stance.y, tz + 0.5) : stance;
      const activeFloors = centered ? [vec(tx, ty - 1, tz)] : floors;
      const activeBodyCells = centered ? bodyCells.filter(cell => cell.x === tx && cell.z === tz) : bodyCells;
      const floor = activeFloors.find(cell => cell.x === tx && cell.z === tz) ?? activeFloors[0]!;
      const missing = [...activeBodyCells, floor].find(cell => !blocks.has(formatCell(cell)));
      if (requireComplete && missing !== undefined) return null;
      const verticalTolerance = requireComplete ? (targetKind === "feet" ? 0.05 : 0.01) : 0;
      const blocked = activeBodyCells.find(cell => obstructs(activeStance, cell, verticalTolerance));
      if (blocked !== undefined) {
        const name = blocks.get(formatCell(blocked))!.name;
        if (blocked.x !== tx || blocked.z !== tz) {
          return `TARGET_FEET_WALL_OVERLAP: feet (${round2(activeStance.x)},${round2(activeStance.y)},${round2(activeStance.z)}) overlaps ${name} at ${formatCell(blocked)}; cell (${tx},${ty},${tz}) is open — use target.kind="cell" or feet (${tx + 0.5},${ty},${tz + 0.5})`;
        }
        if (blocked.y !== ty) {
          return `TARGET_HEADROOM_BLOCKED: ${formatCell(blocked)} is blocked by ${name}; standing feet at (${tx},${ty},${tz}) require 2 air cells`;
        }
        const top = vec(tx + 0.5, ty + 1, tz + 0.5);
        if (standableAt(top)) {
          return `TARGET_OCCUPIED: target cell (${tx},${ty},${tz}) is occupied by ${name}; to stand on top of (${tx},${ty},${tz}), target (${tx},${ty + 1},${tz})`;
        }
        return `TARGET_OCCUPIED: target cell (${tx},${ty},${tz}) is occupied by ${name}; standing feet require air at (${tx},${ty},${tz}) and (${tx},${ty + 1},${tz}) with solid support at (${tx},${ty - 1},${tz})`;
      }
      const supportCells = [...activeFloors, ...activeBodyCells.filter(cell => cell.y === ty)];
      const recessedSupport =
        Number.isInteger(activeStance.y) &&
        activeFloors.some(cell => recessedFloorSupported(activeStance, cell));
      if (!recessedSupport && supportCells.every(cell => blocks.has(formatCell(cell)) && !supports(activeStance, cell, verticalTolerance))) {
        return `TARGET_NO_SUPPORT: (${tx},${ty - 1},${tz}) is ${blocks.get(formatCell(floor))!.name}; no solid floor beneath target feet (${tx},${ty},${tz})`;
      }
      if (reportUnobserved && missing !== undefined) {
        if (!hasTargetObservations && startFeet !== undefined && distance3d(startFeet, targetPosition) > 64) return null;
        const name = unresolvedShapes.get(formatCell(missing));
        if (name !== undefined) return `TARGET_UNOBSERVED: standing geometry of ${name} at ${formatCell(missing)} is unknown`;
        return `TARGET_UNOBSERVED: cell ${formatCell(missing)} required for standing at (${tx},${ty},${tz}) was not observed`;
      }
      // A ceiling at the start describes one movement constraint, not an impossible target.
      if (!requireComplete && startHead !== null && startFeet !== undefined &&
          obstructs(vec(Math.floor(startFeet.x) + 0.5, startHead.y, Math.floor(startFeet.z) + 0.5), startHead)) {
        return `START_HEADROOM_BLOCKED: ${formatCell(startHead)} is blocked by ${blocks.get(formatCell(startHead))!.name}; climbing/jumping up from y=${Math.floor(startFeet.y)} requires air at y=${startHead.y}`;
      }
      return null;
    }
    function resolveSurface(arrival?: Extract<MinecraftTravelArrival, { kind: "near" }>) {
      const verticalRange = targetKind === "feet" && arrival !== undefined && arrival.metric !== "horizontal"
        ? Math.min(TARGET_SURFACE_Y_RANGE, Math.max(FEET_CELL_SURFACE_TOLERANCE, arrival.radius) + 1e-6)
        : TARGET_SURFACE_Y_RANGE;
      const surface = targetKind === "cell" || Number.isInteger(stance.y)
        ? surfaceAt(stance, verticalRange) : undefined;
      if (surface !== undefined) {
        return surface.y === stance.y ? undefined : vec(targetPosition.x, surface.y, targetPosition.z);
      }
      if (targetKind === "feet" && arrival !== undefined && arrival.radius >= FEET_CELL_ALIGNMENT_RADIUS &&
          Number.isInteger(stance.x) && Number.isInteger(stance.z)) {
        return surfaceAt(vec(tx + 0.5, stance.y, tz + 0.5), verticalRange);
      }
      return undefined;
    }
    return { standableAt, resolveSurface, diagnose, hasTargetObservations };
  }

  function diagnoseStandingTargetCell(
    targetPosition: MinecraftNavigationVec3,
    startFeet?: MinecraftNavigationVec3,
    reportUnobserved = false,
    targetKind: "feet" | "cell" = "cell",
    requireComplete = false,
    centered = false
  ): string | null {
    return observeStandingTarget(targetPosition, targetKind, startFeet)?.diagnose(
      reportUnobserved,
      requireComplete,
      centered
    ) ?? null;
  }

  function portalTargetOpeningNote(intent: FrozenTravelIntent): string | null {
    if (intent.target.kind !== "reach-block" || typeof body.readBlocks !== "function") {
      return null;
    }
    return describeNetherPortalOpening((cells) => body.readBlocks!(cells), {
      x: Math.floor(intent.target.position.x),
      y: Math.floor(intent.target.position.y),
      z: Math.floor(intent.target.position.z),
    });
  }

  /** Stop on proven destination geometry; a blocked center alone does not rule out a near arrival. */
  function checkStalledTravelTarget(
    state: RunState,
    intent: FrozenTravelIntent,
    feet: MinecraftNavigationVec3,
    reportUnobserved: boolean,
    prechecked?: string | null
  ): string | null {
    if (intent.target.kind === "reach-block") {
      const reachDiag = diagnoseReachBlockTarget(intent, feet, false);
      const portalNote = portalTargetOpeningNote(intent);
      if (reachDiag === null) return portalNote;
      return portalNote === null ? reachDiag : `${reachDiag}; ${portalNote}`;
    }
    const near = intent.arrival.kind === "near" ? intent.arrival : null;
    const suppressNearCenterBlocker =
      near !== null &&
      (state.anchoredNearTargetTried ||
        (near.radius > 2.5 && distance3d(feet, intent.target.position) > near.radius + 4));
    const cellAlignedFeet =
      near !== null &&
      intent.target.kind === "feet" &&
      near.radius >= FEET_CELL_ALIGNMENT_RADIUS &&
      Number.isInteger(intent.target.position.x) &&
      Number.isInteger(intent.target.position.z);
    const evidence = prechecked == null ? observeStandingTarget(intent.target.position, intent.target.kind, feet) : null;
    const diag = prechecked ?? evidence?.diagnose(reportUnobserved, false, cellAlignedFeet) ?? null;
    if (diag === null) return null;
    const isInvalidCenterDiag =
      INVALID_STANDING_TARGET.test(diag) ||
      diag.startsWith("TARGET_FEET_WALL_OVERLAP:");
    if (suppressNearCenterBlocker && isInvalidCenterDiag) {
      return null;
    }
    let provenNearBlocker: string | null = null;
    if (
      near !== null &&
      prechecked == null &&
      isInvalidCenterDiag &&
      (near.radius > 2.5 || near.metric === "horizontal")
    ) {
      const volume = resolveStandableNearTarget(intent, feet, true, true);
      if (volume !== null && "standable" in volume) {
        return null;
      }
      if (
        volume !== null &&
        "incomplete" in volume &&
        state.lastSearch?.boundaries.some(
          (boundary) => boundary.status === "BLOCKED" && SOLID_OBSTRUCTION.test(boundary.reason)
        )
      ) {
        return null;
      }
      if (volume !== null && "blocker" in volume) {
        provenNearBlocker = volume.blocker;
      }
    }
    if (INVALID_STANDING_TARGET.test(diag) && (intent.arrival.allowFrontier !== true || state.segments.length === 0)) {
      let blocker: string | null | undefined = prechecked ?? provenNearBlocker;
      if (blocker == null && near === null && evidence?.resolveSurface() === undefined) {
        blocker = evidence?.diagnose(false, true);
      } else if (blocker == null && near !== null && near.metric !== "horizontal" && near.radius <= 2.5) {
        const volume = resolveStandableNearTarget(intent, feet, true);
        if (volume !== null && "blocker" in volume) blocker = volume.blocker;
      }
      if (blocker != null) {
        const boundary = state.lastStopDetail;
        state.lastStopDetail = boundary?.startsWith("BLOCKED:") && !boundary.includes(blocker)
          ? `${blocker}; ${boundary}` : blocker;
        throw new NavigationStop("NO_PATH", "no_path_geometry");
      }
    }
    if (near !== null && near.radius >= FEET_CELL_ALIGNMENT_RADIUS && near.radius < 1) {
      const tx = Math.floor(intent.target.position.x);
      const tz = Math.floor(intent.target.position.z);
      return `${diag}; cell-aligned radius ${round2(near.radius)} < 1 requires column (${tx},${tz})`;
    }
    return diag;
  }

  function resolveStandableNearTarget(
    intent: FrozenTravelIntent,
    feet: MinecraftNavigationVec3,
    precheck: boolean
  ): { anchor: MinecraftNavigationVec3; unique: boolean } | { resolved: MinecraftNavigationVec3 } | { blocker: string } | null;
  function resolveStandableNearTarget(
    intent: FrozenTravelIntent,
    feet: MinecraftNavigationVec3,
    precheck: true,
    stalledProbe: true
  ): { blocker: string } | { standable: true } | { incomplete: true } | null;
  function resolveStandableNearTarget(
    intent: FrozenTravelIntent,
    feet: MinecraftNavigationVec3,
    precheck: boolean,
    stalledProbe = false
  ):
    | { anchor: MinecraftNavigationVec3; unique: boolean }
    | { resolved: MinecraftNavigationVec3 }
    | { blocker: string }
    | { standable: true }
    | { incomplete: true }
    | null {
    const { target, arrival } = intent;
    if (arrival.kind !== "near" || target.kind === "reach-block") return null;
    const metric = arrival.metric ?? "3d";
    // A horizontal metric ignores Y, so only the 2.5 radius volume is bounded
    // enough to prove complete. A 3D radius up to 4 can be proven fully.
    const precheckRadiusLimit = metric === "horizontal" ? 2.5 : MAX_PROVEN_NEAR_RADIUS;
    if (precheck && !stalledProbe && arrival.radius > precheckRadiusLimit) return null;
    const wideFastFailOnly = precheck && !stalledProbe && arrival.radius > 2.5;
    if (wideFastFailOnly) {
      // Before reading the wider volume, require the target column itself to
      // be proven invalid. A valid center never needs this fast-fail.
      const targetDiagnosis = diagnoseStandingTargetCell(target.position, feet, false, target.kind);
      if (targetDiagnosis === null || !INVALID_STANDING_TARGET.test(targetDiagnosis)) return null;
    }
    const reference = target.kind === "cell"
      ? vec(target.position.x + 0.5, target.position.y, target.position.z + 0.5)
      : target.position;
    const nominal = vec(Math.floor(reference.x) + 0.5, Math.floor(reference.y), Math.floor(reference.z) + 0.5);
    const candidates: MinecraftNavigationVec3[] = [];
    if (precheck) {
      const extent = Math.min(MAX_PROVEN_NEAR_RADIUS, Math.floor(arrival.radius));
      const vertical = metric === "horizontal" ? 2 : extent;
      for (let dx = -extent; dx <= extent; dx++) {
        for (let dz = -extent; dz <= extent; dz++) {
          for (let dy = -vertical; dy <= vertical; dy++) {
            const candidate = vec(nominal.x + dx, nominal.y + dy, nominal.z + dz);
            if (arrivalDistance(reference, metric, candidate) <= arrival.radius) candidates.push(candidate);
          }
        }
      }
      const offColumn = (point: MinecraftNavigationVec3) => Number(point.x !== nominal.x || point.z !== nominal.z);
      candidates.sort((a, b) => offColumn(a) - offColumn(b) ||
        distance3d(a, nominal) - distance3d(b, nominal) || b.y - a.y);
    } else {
      // Preserve the bounded, post-search column retry for larger or inconclusive volumes.
      for (const dy of [0, 1, -1, -2]) {
        const candidate = vec(nominal.x, nominal.y + dy, nominal.z);
        if (arrivalDistance(reference, metric, candidate) <= arrival.radius) candidates.push(candidate);
      }
    }
    if (candidates.length === 0) return null;
    const completeVolume = arrival.radius <= MAX_PROVEN_NEAR_RADIUS && metric !== "horizontal";
    const evidence = observeStandingTarget(target.position, target.kind, feet, candidates);
    if (evidence === null || !evidence.hasTargetObservations) return null;
    const resolved = evidence.resolveSurface(arrival);
    if (resolved !== undefined) {
      if (stalledProbe) return { standable: true };
      return wideFastFailOnly ? null : { resolved };
    }
    if (precheck && !stalledProbe) {
      if (target.kind === "feet" &&
          (arrival.radius < FEET_CELL_ALIGNMENT_RADIUS ||
            !Number.isInteger(reference.x) || !Number.isInteger(reference.z)) &&
          horizontalDistance(reference, nominal) > arrival.radius) {
        const blocker = evidence.diagnose(false, false);
        if (blocker?.startsWith("TARGET_FEET_WALL_OVERLAP:")) return { blocker };
      }
    }
    const standings = candidates.map(candidate =>
      target.kind === "feet" && arrival.radius < FEET_CELL_ALIGNMENT_RADIUS &&
        travelRemaining(intent, candidate) > arrival.radius ? null : evidence.standableAt(candidate)
    );
    const nominalIndex = candidates.findIndex(
      candidate => candidate.x === nominal.x && candidate.y === nominal.y && candidate.z === nominal.z
    );
    if (stalledProbe) {
      if (standings.includes(true)) return { standable: true };
      if (standings.includes(null) || !completeVolume) return { incomplete: true };
    } else if ((nominalIndex >= 0 && standings[nominalIndex] === true) || (precheck && standings.includes(null))) {
      return null;
    }
    const best = standings.indexOf(true);
    if (best >= 0) {
      // The wider volume is a fast-fail probe only: leave an attainable
      // stance to the ordinary search/anchoring path so pre-search target
      // resolution is unchanged.
      if (wideFastFailOnly) return null;
      const unique = precheck && completeVolume &&
        standings.indexOf(true, best + 1) === -1 &&
        !(target.kind === "feet" && nominalIndex < 0);
      return { anchor: candidates[best]!, unique };
    }
    // An incomplete volume can identify an anchor without ruling out unsampled stances.
    if (!precheck || !completeVolume) return null;
    // A fractional feet target can still stand at `target.position` when its cell center fell outside radius.
    if (target.kind === "feet" && nominalIndex < 0 && evidence.diagnose(false, true) === null) return null;
    const cellAlignedFeet = target.kind === "feet" && arrival.radius >= FEET_CELL_ALIGNMENT_RADIUS &&
      Number.isInteger(reference.x) && Number.isInteger(reference.z);
    const detail = evidence.diagnose(false, false, cellAlignedFeet);
    const radiusDetail = `no standable cell within arrival radius ${arrival.radius}`;
    return { blocker: detail === null ? radiusDetail : `${detail}; ${radiusDetail}` };
  }

  function diagnoseReachBlockTarget(
    intent: FrozenTravelIntent,
    feet: MinecraftNavigationVec3,
    precheck: boolean
  ): string | null {
    if (intent.arrival.kind !== "reach-block") return null;
    const radius = intent.arrival.radius ?? DEFAULT_REACH_RADIUS;
    const tx = Math.floor(intent.target.position.x);
    const ty = Math.floor(intent.target.position.y);
    const tz = Math.floor(intent.target.position.z);
    const minGroundTopReach = PLAYER_EYE_HEIGHT + 0.5;
    const radiusHint = radius < minGroundTopReach - 1e-6
      ? `TARGET_REACH_RADIUS: reach-block radius ${round2(radius)} < ${round2(minGroundTopReach)}m cannot be satisfied from on top of a flat ground block (eye height is ${PLAYER_EYE_HEIGHT}m above feet; omit arrival.radius for default ${DEFAULT_REACH_RADIUS}m or use target.kind="cell" at (${tx},${ty + 1},${tz}))`
      : null;
    const maxRadius = precheck ? 2.5 : 4.5;
    if (radius > maxRadius || distance3d(feet, intent.target.position) > 32) {
      return precheck ? null : radiusHint;
    }
    const center = vec(tx + 0.5, ty + 0.5, tz + 0.5);
    const hExtent = Math.ceil(radius);
    const minY = Math.floor(center.y - PLAYER_EYE_HEIGHT - radius);
    const maxY = Math.ceil(center.y - PLAYER_EYE_HEIGHT + radius);
    const candidates: MinecraftNavigationVec3[] = [];
    for (let dx = -hExtent; dx <= hExtent; dx += 1) {
      for (let dz = -hExtent; dz <= hExtent; dz += 1) {
        for (let cy = minY; cy <= maxY; cy += 1) {
          const eye = vec(tx + dx + 0.5, cy + PLAYER_EYE_HEIGHT, tz + dz + 0.5);
          if (distance3d(eye, center) <= radius + 1e-6) {
            candidates.push(vec(tx + dx + 0.5, cy, tz + dz + 0.5));
          }
        }
      }
    }
    if (candidates.length === 0) return precheck ? null : radiusHint;
    const topStance = vec(tx + 0.5, ty + 1, tz + 0.5);
    const evidence = observeStandingTarget(vec(tx, ty, tz), "cell", feet, [...candidates, topStance]);
    if (evidence === null || !evidence.hasTargetObservations) {
      return precheck ? null : radiusHint;
    }
    const standings = candidates.map((candidate) => evidence.standableAt(candidate));
    if (standings.includes(true) || standings.includes(null)) {
      return precheck ? null : radiusHint;
    }
    if (evidence.standableAt(topStance) === true) {
      return `TARGET_REACH_UNREACHABLE: no standable stance places eye within reach-block radius ${round2(radius)} of (${tx},${ty},${tz}) (standing on top at (${tx},${ty + 1},${tz}) has eye distance ${round2(minGroundTopReach)}m; omit arrival.radius for default ${DEFAULT_REACH_RADIUS}m, pass radius >= 2.2, or use target.kind="cell" at (${tx},${ty + 1},${tz}))`;
    }
    return `TARGET_REACH_UNREACHABLE: no observed standable stance places eye within reach-block radius ${round2(radius)} of (${tx},${ty},${tz}) (eye height is ${PLAYER_EYE_HEIGHT}m above feet; omit arrival.radius for default ${DEFAULT_REACH_RADIUS}m or target an exposed standable cell)`;
  }

  function checkExactTarget(state: RunState, intent: FrozenTravelIntent, feet: MinecraftNavigationVec3) {
    if (intent.target.kind === "reach-block") return;
    const evidence = observeStandingTarget(intent.target.position, intent.target.kind, feet);
    const resolved = state.standingTarget === null ? evidence?.resolveSurface() : undefined;
    if (resolved !== undefined) {
      state.standingTarget = resolved;
      return;
    }
    return evidence?.diagnose(false, true);
  }

  async function observedCliff(
    gap: MinecraftNavigationVec3,
    feet: MinecraftNavigationVec3,
    dimension: string,
    checkFarBank: boolean,
  ) {
    const { x, y, z } = gap;
    const dx = x - Math.floor(feet.x);
    const dz = z - Math.floor(feet.z);
    const adjacent = Math.max(Math.abs(dx), Math.abs(dz)) === 1 && Math.abs(y - (Math.ceil(feet.y) - 1)) <= 1;
    const live = adjacent ? body.readBlocks?.bind(body) : undefined;
    const readLive = (cells: readonly MinecraftNavigationVec3[]) =>
      live?.(cells).facts.map(fact => fact.status === "observed" ? fact.block : null) ?? [];
    const air = (block: string | null | undefined) => block != null && AIR_BLOCKS.has(block);
    const column = Array.from({ length: CLIFF_DROP_DEPTH }, (_, depth) => ({ x, y: y - depth, z }));
    const current = readLive(column);
    if (current.some(block => block !== null && !air(block))) return;
    const mapped = current.length !== column.length || !current.every(air);
    const stored = mapped && footprintMemory !== undefined ? await rememberedBlockReader(footprintMemory, dimension) : undefined;
    if (mapped && (stored === undefined || !column.every(cell => air(stored(cell))))) return;
    if (checkFarBank) {
      // Only an observed level or raised bank across a continuous short gap preserves the bridge hint.
      for (let width = 1; width <= 3; width += 1) {
        const bank = [0, 1, 2, 3].map(rise => ({ x: x + Math.sign(dx) * width, y: y + rise, z: z + Math.sign(dz) * width }));
        const [floor, foot, head, above] = stored === undefined ? readLive(bank) : bank.map(stored);
        if ([floor, foot, head].every(air)) continue;
        const support = air(foot) ? floor : foot;
        const headroom = air(head) && (air(foot) || air(above));
        if (headroom && support != null && !NON_SUPPORT_BLOCKS.has(support) && !FLUID_BLOCKS.has(support)) return;
        break;
      }
    }
    return `cliffDrop>=${CLIFF_DROP_DEPTH}${mapped ? " (mapped)" : ""}`;
  }

  async function cliffDropNote(
    state: RunState,
    intent: FrozenTravelIntent | FrozenExploreIntent,
    status: MinecraftTravelStatus | MinecraftExploreStatus,
  ) {
    const detail = state.lastStopDetail ?? "";
    const feet = state.lastMeasure?.feet;
    if (!["BLOCKED", "NO_PATH", "BUDGET_EXHAUSTED", "INSUFFICIENT_EVIDENCE"].includes(status) ||
        feet == null || state.scope === null || state.displacementUnknown || !MISSING_SUPPORT_DETAIL.test(detail) ||
        NON_EDITABLE_BLOCKER_DETAIL.test(detail)) return;
    const targetDrop = intent.kind === "travel" ? feet.y - intent.target.position.y : 0;
    const gap = /missing support at \(\s*(-?\d+),\s*(-?\d+),\s*(-?\d+)\s*\)/i.exec(detail);
    const depth = gap === null ? undefined : await observedCliff(
      vec(Number(gap[1]), Number(gap[2]), Number(gap[3])), feet, state.scope.dimension,
      intent.kind === "travel" && targetDrop <= 0,
    ).catch((error: unknown) => {
      state.diagnostics.push(`cliff depth evidence unavailable: ${String(error)}`);
      return undefined;
    });
    if (depth === undefined && targetDrop < CLIFF_DROP_DEPTH) return;
    return [
      ...(depth === undefined ? [] : [depth]),
      ...(targetDrop >= CLIFF_DROP_DEPTH ? [`targetDrop=${round2(targetDrop)}`] : []),
      intent.kind === "explore"
        ? "wider maxLateral permits cliff detours; descent needs a gentler slope or stairs_down carved into an adjacent solid rock face"
        : "horizontal bridging preserves elevation",
    ].join("; ");
  }

  async function nearbyDoorway(
    state: RunState, intent: FrozenTravelIntent | FrozenExploreIntent, status: MinecraftTravelStatus | MinecraftExploreStatus,
    snapshot: MinecraftObservationSnapshot | undefined,
  ) {
    const feet = state.lastMeasure?.feet;
    const target = intent.kind === "travel" ? intent.target.position : feet;
    const detail = state.lastStopDetail ?? "";
    if ((status !== "NO_PATH" && status !== "BUDGET_EXHAUSTED" && status !== "BLOCKED") ||
        feet == null || target == null || state.scope === null || state.displacementUnknown ||
        (intent.kind === "travel" && distance3d(feet, travelSearchTarget(state, intent, feet).target) > 20) ||
        MISSING_SUPPORT_DETAIL.test(detail) || NON_EDITABLE_BLOCKER_DETAIL.test(detail)) return;
    const searchHitWall = state.lastSearch?.boundaries.some(
      boundary => boundary.status === "BLOCKED" && SOLID_OBSTRUCTION.test(boundary.reason)
    ) ?? false;
    if (!SOLID_OBSTRUCTION.test(detail) && !searchHitWall) return;
    const readMapped = footprintMemory === undefined ? undefined :
      (await import("../spatial/memory.ts")).readSpatialVisionCell.bind(undefined, footprintMemory, state.scope.dimension);
    if (scopeChanged(state.scope)) return;

    // Navigation's collision samples can see through walls. Only vision,
    // direct body contact and an observed action may disclose a block name.
    const visible = new Map<string, NonNullable<ReturnType<typeof blockStateOfSample>>>();
    for (const sample of snapshot?.observations ?? []) {
      if (sample.subject.kind !== "block" || sample.status !== "observed" ||
          !(sample.origin === "current_view" || (sample.origin === "local_sensor" &&
            (sample.key === "world.support_block" || sample.key === "world.body_cell_block")))) continue;
      const block = blockStateOfSample(sample, sample.subject.position);
      const key = formatCell(sample.subject.position);
      if (block !== null && (block.stateComplete || !visible.has(key))) visible.set(key, block);
    }
    const span = (a: number, b: number, pad: number) => [Math.floor(Math.min(a, b)) - pad, Math.floor(Math.max(a, b)) + pad] as const;
    const [minX, maxX] = span(feet.x, target.x, 16);
    const [minZ, maxZ] = span(feet.z, target.z, 16);
    const [minY, maxY] = span(feet.y, target.y, 2);
    let nearest = Infinity;
    let note: string | undefined;
    for (let x = minX; x <= maxX; x++) {
      for (let z = minZ; z <= maxZ; z++) {
        for (let y = minY; y <= maxY; y++) {
          const distance = Math.hypot(x + 0.5 - feet.x, y + 0.5 - feet.y, z + 0.5 - feet.z);
          if (distance >= nearest) continue;
          const position = { x, y, z };
          const key = formatCell(position);
          const local = visible.get(key)?.state;
          const cell = readMapped?.(position);
          const mapped = cell?.observed && cell.freshness !== "STALE" &&
            (cell.source === "vision" || cell.source === "agent_action") ? cell : undefined;
          const name = local?.name ?? mapped?.state.name;
          if (name === undefined || !DOOR_OR_GATE.test(name)) continue;
          const remembered = mapped?.state.name === name ? mapped : undefined;
          const open = local?.properties.open ?? remembered?.state.properties.open;
          const previous = remembered?.sessionCurrent === false && local?.properties.open === undefined;
          note = `${name}@${key} [${open === "true" ? "open" : open === "false" ? "closed" : "unknown"}]${previous ? " (previous session)" : ""}`;
          nearest = distance;
        }
      }
    }
    return note;
  }

  async function nearbyWallOpenings(
    state: RunState,
    status: MinecraftExploreStatus,
    stopReason: string,
  ): Promise<string | undefined> {
    const detail = state.lastStopDetail ?? "";
    const feet = state.lastMeasure?.feet;
    const solidStop =
      (status === "BLOCKED" && (stopReason === "no_path_geometry" || stopReason === "blocked")) ||
      (status === "BUDGET_EXHAUSTED" && stopReason === "edit_budget_exhausted");
    if (!solidStop || footprintMemory === undefined || feet == null || state.scope === null ||
        state.displacementUnknown || MISSING_SUPPORT_DETAIL.test(detail) ||
        NON_EDITABLE_BLOCKER_DETAIL.test(detail)) return;
    const searchHitWall = state.lastSearch?.boundaries.some(
      boundary => boundary.status === "BLOCKED" && SOLID_OBSTRUCTION.test(boundary.reason)
    ) ?? false;
    if (stopReason !== "edit_budget_exhausted" && !SOLID_OBSTRUCTION.test(detail) && !searchHitWall) return;

    const { readSpatialVisionCell } = await import("../spatial/memory.ts");
    if (scopeChanged(state.scope)) return;
    const dim = state.scope.dimension;
    // Only non-stale vision or agent_action cells disclose local openings; unobserved cells stay unknown.
    const readObserved = (x: number, y: number, z: number): string | null => {
      const cell = readSpatialVisionCell(footprintMemory, dim, { x, y, z });
      return cell.observed && cell.freshness !== "STALE" &&
        (cell.source === "vision" || cell.source === "agent_action")
        ? cell.state.name
        : null;
    };
    const isAir = (name: string | null) => name !== null && AIR_BLOCKS.has(name);
    const isSupport = (name: string | null) =>
      name !== null && !AIR_BLOCKS.has(name) && !NON_SUPPORT_BLOCKS.has(name) && !FLUID_BLOCKS.has(name);
    const isStandable = (x: number, y: number, z: number) =>
      isAir(readObserved(x, y, z)) && isAir(readObserved(x, y + 1, z)) && isSupport(readObserved(x, y - 1, z));

    const bx = Math.floor(feet.x);
    const by = Math.floor(feet.y);
    const bz = Math.floor(feet.z);
    const clues: string[] = [];
    for (const [label, dx, dz] of WALL_OPENING_CARDINALS) {
      let cx = bx;
      let cy = by;
      let cz = bz;
      let steps = 0;
      for (let step = 1; step <= WALL_OPENING_PROBE_STEPS; step += 1) {
        const nx = cx + dx;
        const nz = cz + dz;
        let nextY: number | undefined;
        if (isStandable(nx, cy, nz)) {
          nextY = cy;
        } else if (isAir(readObserved(cx, cy + 2, cz)) && isStandable(nx, cy + 1, nz)) {
          nextY = cy + 1;
        } else if (isAir(readObserved(nx, cy + 1, nz)) && isStandable(nx, cy - 1, nz)) {
          nextY = cy - 1;
        }
        if (nextY === undefined) break;
        cx = nx;
        cy = nextY;
        cz = nz;
        steps = step;
      }
      if (steps >= WALL_OPENING_MIN_STEPS) {
        clues.push(`${label} ${steps >= WALL_OPENING_PROBE_STEPS ? `>=${WALL_OPENING_PROBE_STEPS}m` : `${steps}m`}`);
      }
    }

    const findVertical = (sign: 1 | -1) => {
      for (let delta = 2; delta <= WALL_OPENING_VERTICAL_MAX; delta += 1) {
        const y = by + sign * delta;
        for (const [ox, oz] of [[0, 0], [0, -1], [1, 0], [0, 1], [-1, 0]] as const) {
          if (isStandable(bx + ox, y, bz + oz)) {
            return `${sign > 0 ? "above +" : "below -"}${delta}y @(${bx + ox},${y},${bz + oz})`;
          }
        }
      }
      return undefined;
    };
    const above = findVertical(1);
    const below = findVertical(-1);
    if (above !== undefined) clues.push(above);
    if (below !== undefined) clues.push(below);
    return clues.length > 0 ? clues.join(", ") : undefined;
  }

  function classifyBlockerKind(options: {
    readonly status: MinecraftTravelStatus | MinecraftExploreStatus;
    readonly stopReason: string;
    readonly detail: string;
    readonly state: RunState;
    readonly remaining: number | null;
    readonly cliff?: string;
    readonly doorway?: string;
  }): MinecraftNavigationBlockerKind | undefined {
    const { status, stopReason, detail, state, remaining, cliff, doorway } = options;
    if (
      status === "ARRIVED" ||
      status === "EXPLORED" ||
      status === "CANCELLED" ||
      status === "UNAVAILABLE" ||
      status === "BUSY"
    ) {
      return undefined;
    }
    if (stopReason === "observed_hostile") return "hostile";
    if (
      stopReason === "invalid_request" ||
      (!/^;\s*detail=BLOCKED:\s*collision\b/i.test(detail) &&
        (INVALID_STANDING_TARGET.test(detail) ||
          /\bTARGET_(?:FEET_WALL_OVERLAP|REACH_RADIUS|REACH_UNREACHABLE)\b/.test(detail)))
    ) {
      return "invalid_target";
    }
    const protectedBlock = protectedBlockerName(detail);
    const searchHitWall = state.lastSearch?.boundaries.some(
      (boundary) => boundary.status === "BLOCKED" && SOLID_OBSTRUCTION.test(boundary.reason)
    ) ?? false;
    if (
      /\bclosed (?:door|gate)\b|\bclosed [a-z0-9_]*_(?:door|fence_gate)\b/i.test(detail) ||
      (protectedBlock !== null && DOOR_OR_GATE.test(protectedBlock)) ||
      (doorway !== undefined && doorway.includes("[closed]") && (SOLID_OBSTRUCTION.test(detail) || searchHitWall))
    ) {
      return "closed_door";
    }
    if (stopReason === "solid_terrain_ahead") {
      return "solid_wall";
    }
    if (protectedBlock !== null || /protected structure\/utility block/i.test(detail)) {
      return "protected_block";
    }
    if (
      stopReason === "open_water_ahead" ||
      /\b(?:route enters water|body is in water|refused to mine fluid|water_barrier|open_water_ahead|is water\b|water gap)\b/i.test(detail) ||
      /\bwater_or_gap_exceeds_edit_budget\b/i.test(detail) && /\bwater|fluid|lava\b/i.test(detail)
    ) {
      return "water_barrier";
    }
    if (
      cliff !== undefined ||
      MISSING_SUPPORT_DETAIL.test(detail) ||
      /\b(?:cliffDrop|void_edge|stop=edge|water_or_gap_exceeds_edit_budget)\b/i.test(detail)
    ) {
      return "cliff_or_void";
    }
    if (SOLID_OBSTRUCTION.test(detail) || searchHitWall) {
      return "solid_wall";
    }
    if (
      status === "BUDGET_EXHAUSTED" &&
      (stopReason === "maxDistance" || remaining === null || remaining > 16)
    ) {
      return "budget_long_range";
    }
    return undefined;
  }

  function resolveNearbyEntryFacts(
    state: RunState,
    status: MinecraftTravelStatus | MinecraftExploreStatus,
    feet: MinecraftNavigationVec3 | null
  ): {
    readonly nearestCorridorEntry?: MinecraftNavigationNearbyEntry;
    readonly nearestShaftEntry?: MinecraftNavigationVec3;
  } {
    if (
      status === "ARRIVED" ||
      status === "EXPLORED" ||
      status === "CANCELLED" ||
      status === "UNAVAILABLE" ||
      status === "BUSY" ||
      feet === null ||
      state.scope === null ||
      state.displacementUnknown
    ) {
      return {};
    }
    let nearestCorridorEntry: MinecraftNavigationNearbyEntry | undefined;
    if (typeof spatial.queryCorridorEntries === "function") {
      try {
        const entries = spatial.queryCorridorEntries({
          dim: state.scope.dimension,
          reference: {
            x: Math.floor(feet.x),
            y: Math.floor(feet.y),
            z: Math.floor(feet.z),
          },
          minVerticalSpan: 10,
          limit: 8,
        });
        const checkConnectivity = createCorridorEntryConnectivityChecker(
          spatial,
          state.scope.dimension,
          feet
        );
        // A giant merged corridor component reports the bot's own feet as its
        // entry (distance 0), and buried/distant isolated fragments with no
        // directed path from feet (`"no"`) are dead-end traps. Prefer a distinct
        // connected shaft opening, allow `"unknown"` off-lattice, and only fall
        // back to a `"no"` opening when it sits at the same elevation within a
        // short walkable gap (`|dy| <= 4 && distance <= 12`).
        const feetY = Math.floor(feet.y);
        const distinct = entries
          .filter((entry) => entry.distance > 2)
          .map((entry) => ({ entry, connectivity: checkConnectivity(entry.entry) }));
        const first =
          distinct.find(({ connectivity }) => connectivity === "yes")?.entry ??
          distinct.find(({ connectivity }) => connectivity === "unknown")?.entry ??
          distinct.find(
            ({ entry }) =>
              Math.abs(entry.entry.y - feetY) <= 4 && entry.distance <= 12
          )?.entry;
        if (first !== undefined) {
          nearestCorridorEntry = Object.freeze({
            position: copyVec(first.entry),
            distance: round2(first.distance),
            minY: first.minY,
            maxY: first.maxY,
            hits: first.hits,
          });
        }
      } catch {
        // Optional read-only entrance lookup never fails a navigation result.
      }
    }
    let nearestShaftEntry: MinecraftNavigationVec3 | undefined;
    if (state.shaftWaypoints !== null && state.shaftWaypoints.length > 0) {
      const index = Math.max(0, Math.min(state.shaftWaypointIndex, state.shaftWaypoints.length - 1));
      const closest =
        state.shaftWaypoints
          .filter((point) => Math.abs(point.y - feet.y) <= 8)
          .sort((a, b) => distance3d(a, feet) - distance3d(b, feet))[0] ??
        state.shaftWaypoints[index]!;
      if (state.relaySource === "corridor") {
        nearestCorridorEntry ??= Object.freeze({
          position: copyVec(closest),
          distance: round2(distance3d(closest, feet)),
        });
      } else {
        nearestShaftEntry = copyVec(closest);
      }
    }
    return {
      ...(nearestCorridorEntry === undefined ? {} : { nearestCorridorEntry }),
      ...(nearestShaftEntry === undefined ? {} : { nearestShaftEntry }),
    };
  }

  function buildTravel(
    intent: FrozenTravelIntent,
    state: RunState,
    status: MinecraftTravelStatus,
    stopReason: string,
    cliff?: string,
    doorway?: string,
  ): MinecraftTravelResult {
    const measured = state.lastMeasure;
    const feet = measured?.feet ?? state.startPose;
    const resolvedIntent = withStandingTarget(intent, state.standingTarget);
    const used = usageOf(state, now());
    const remaining =
      feet === null ? null : round2(travelRemaining(resolvedIntent, feet));
    const targetDistance =
      state.startPose === null
        ? null
        : round2(travelRemaining(resolvedIntent, state.startPose));
    const travelled =
      state.startPose === null || feet === null
        ? 0
        : round2(horizontalDistance(state.startPose, feet));
    const completed = status === "ARRIVED";
    const arrivedAt = completed ? (stopReason === "frontier_arrived" ? "frontier" : "target") : undefined;
    const prefix = state.lastSearch?.prefix;
    let best: MinecraftNavigationVec3 | null = null;
    if (state.segments.length > 0 || arrivedAt === "frontier") {
      const reachedStances = [
        ...(state.startPose === null ? [] : [state.startPose]),
        ...state.trace,
        ...(measured?.feet == null ? [] : [measured.feet]),
      ];
      for (const candidate of reachedStances) {
        if (best === null || travelRemaining(resolvedIntent, candidate) < travelRemaining(resolvedIntent, best)) {
          best = candidate;
        }
      }
    }
    const allowSearchFrontier =
      arrivedAt === "frontier" ||
      status === "NO_PATH" ||
      status === "BLOCKED" ||
      status === "BUDGET_EXHAUSTED";
    if (
      allowSearchFrontier &&
      prefix != null &&
      !prefix.atStart &&
      (best === null || travelRemaining(resolvedIntent, prefix.endpoint) < travelRemaining(resolvedIntent, best))
    ) {
      best = prefix.endpoint;
    }
    const nearestFrontier = best !== null && arrivedAt !== "target" ? Object.freeze({
      position: Object.freeze({ x: Math.floor(best.x), y: Math.floor(best.y), z: Math.floor(best.z) }),
      remainingDistance: round2(travelRemaining(resolvedIntent, best)),
      reason: arrivedAt === "frontier"
        ? (state.lastSearch === null ? "frontier" : stopFromSearch(state.lastSearch, state).reason)
        : stopReason,
    }) : null;
    const continuation = buildContinuation(
      state,
      resolvedIntent,
      status === "FAILED" || status === "UNAVAILABLE" || status === "BUSY",
      completed
    );
    const { nearestCorridorEntry, nearestShaftEntry } = resolveNearbyEntryFacts(state, status, feet);
    let detail = arrivedAt === "frontier" && state.lastStopDetail
      ? `; detail=${state.lastStopDetail}` : formatStopDetail(status, stopReason, state, used, intent);
    if (
      arrivedAt === "frontier" &&
      state.lastEditDiagnostic !== null &&
      !detail.includes(state.lastEditDiagnostic)
    ) {
      detail = detail.length > 0
        ? `${detail}; edit_assist: ${state.lastEditDiagnostic}`
        : `; detail=edit_assist: ${state.lastEditDiagnostic}`;
    }
    const isLocalEditCandidate =
      feet === null ||
      ((remaining === null || remaining <= 16) && Math.abs(intent.target.position.y - feet.y) <= 6);
    const nearbyEntryAvailable =
      (state.shaftWaypoints !== null && state.shaftWaypoints.length > 0) ||
      (nearestCorridorEntry !== undefined && (nearestCorridorEntry.distance ?? Infinity) <= 24);
    if (INVALID_STANDING_TARGET.test(detail)) {
      detail = withoutEditAuthorizationHint(detail);
      if (cliff !== undefined) detail += `; ${cliff}`;
    } else if (
      (status === "NO_PATH" ||
        status === "BUDGET_EXHAUSTED" ||
        status === "BLOCKED" ||
        status === "INSUFFICIENT_EVIDENCE") &&
      (detail.includes("BLOCKED:") || MISSING_SUPPORT_DETAIL.test(detail))
    ) {
      // A known shaft/corridor entry is already an objective opening fact;
      // do not mechanically suggest authorizing a dig through the wall.
      const entryFact = nearbyEntryAvailable ? "corridor_entry" : undefined;
      detail = withProtectedOrMissingEditHint(
        detail,
        intent.editAuthorization !== null || !isLocalEditCandidate,
        cliff,
        doorway,
        entryFact
      );
    }
    const blockerKind = classifyBlockerKind({
      status,
      stopReason,
      detail,
      state,
      remaining,
      ...(cliff === undefined ? {} : { cliff }),
      ...(doorway === undefined ? {} : { doorway }),
    });
    return Object.freeze({
      status,
      stopReason,
      delegationId: intent.delegationId,
      taskKind: "travel",
      ...(arrivedAt === undefined ? {} : { arrivedAt }),
      nearestFrontier,
      ...(blockerKind === undefined ? {} : { blockerKind }),
      ...(doorway === undefined ? {} : { nearbyDoorway: doorway }),
      ...(nearestCorridorEntry === undefined ? {} : { nearestCorridorEntry }),
      ...(nearestShaftEntry === undefined ? {} : { nearestShaftEntry }),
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
      summary: (() => {
        const scopeNote = "; note: travel_to routes only within observed spatial memory and does not probe unobserved terrain (explore_toward probes unobserved terrain along a bearing)";
        const unknownTerrain =
          (status === "INSUFFICIENT_EVIDENCE" && ["unknown_boundary", "insufficient_evidence", "target_not_observed"].includes(stopReason)) ||
          ((status === "NO_PATH" || status === "BUDGET_EXHAUSTED") &&
            (detail.includes("TARGET_UNOBSERVED") || detail.includes("UNKNOWN:") ||
              state.lastSearch?.boundaries.some(boundary => boundary.status === "UNKNOWN")));
        // Consumers match the trailing detail, including the authorization hint.
        const terrainNote = unknownTerrain && !detail.includes(scopeNote) ? scopeNote : "";
        const shaftRelayNote =
          status !== "ARRIVED" &&
          status !== "CANCELLED" &&
          feet !== null &&
          state.shaftWaypoints !== null &&
          state.shaftWaypoints.length > 0 &&
          (state.relaySource === "corridor" ||
            Math.abs(intent.target.position.y - feet.y) >= 12)
            ? (() => {
                const index = Math.max(0, Math.min(state.shaftWaypointIndex, state.shaftWaypoints.length - 1));
                const relay = state.shaftWaypoints
                  .filter(point => Math.abs(point.y - feet.y) <= 8)
                  .sort((a, b) => distance3d(a, feet) - distance3d(b, feet))[0] ?? state.shaftWaypoints[index]!;
                const label = state.relaySource === "corridor"
                  ? "nearbyCorridorRelay"
                  : "nearbyShaftRelay";
                return `; ${label}=${formatCell(relay)}`;
              })()
            : nearestCorridorEntry !== undefined && (nearestCorridorEntry.distance ?? Infinity) <= 24
              ? `; nearbyCorridorEntry=${formatCell(nearestCorridorEntry.position)}${nearestCorridorEntry.minY !== undefined && nearestCorridorEntry.maxY !== undefined ? ` (y=${nearestCorridorEntry.minY}..${nearestCorridorEntry.maxY})` : ""}`
              : "";
        const deepestNote =
          status !== "ARRIVED" &&
          status !== "CANCELLED" &&
          feet !== null &&
          intent.target.position.y < feet.y - 0.5 &&
          state.deepestReachable !== null &&
          state.deepestReachable.y < feet.y - 0.5
            ? `; deepestReachable=(${Math.floor(state.deepestReachable.x)},${Math.floor(state.deepestReachable.y)},${Math.floor(state.deepestReachable.z)}) (y=${Math.floor(state.deepestReachable.y)}, ${round2(feet.y - state.deepestReachable.y)}m below current pos)`
            : "";
        const frontierNote = nearestFrontier === null || status === "CANCELLED" ? "" :
          `;${arrivedAt === "frontier" ? " arrivedAt=frontier;" : ""} nearestFrontier=(${nearestFrontier.position.x},${nearestFrontier.position.y},${nearestFrontier.position.z}) rem=${nearestFrontier.remainingDistance}m`;
        const doorwayNote = doorway === undefined ? "" : `; nearbyDoorway=${doorway}`;
        const oneWayDropNote =
          state.oneWayDrops > 0
            ? `; oneWayDrops=${state.oneWayDrops} (max ${state.maxOneWayDrop} blocks; pure walk/jump cannot retrace upward)`
            : "";
        const base = `travel_to ${status} (${stopReason}); position=${feet === null ? "unknown" : `${round2(feet.x)},${round2(feet.y)},${round2(feet.z)}`}; remaining=${remaining ?? "unknown"}; segments=${state.segments.length}${doorwayNote}${frontierNote}${state.editsUsed > 0 ? `; edits=${state.editsUsed}` : ""}${oneWayDropNote}${terrainNote}${detail}${shaftRelayNote}${deepestNote}`;
        if (status === "BUDGET_EXHAUSTED" && stopReason === "maxDistance") {
          return `${base}; initialTargetDistance=${targetDistance ?? "unknown"}; remainingTargetDistance=${remaining ?? "unknown"}`;
        }
        if (
          arrivedAt === "target" &&
          feet !== null &&
          intent.arrival.kind === "near"
        ) {
          const notes: string[] = [];
          if (
            state.segments.length === 0 &&
            remaining !== null &&
            remaining > 0.25
          ) {
            notes.push(
              intent.target.kind === "feet"
                ? 'already within arrival radius (0 movement performed); use target.kind="cell" with arrival.kind="exact" (or a smaller near radius) to move onto the target cell'
                : 'already within arrival radius (0 movement performed); use arrival.kind="exact" or a smaller radius to move onto the target cell'
            );
          }
          if ((intent.arrival.metric ?? "horizontal") === "horizontal") {
            const targetY = intent.target.position.y;
            const dy = round2(targetY - feet.y);
            if (Math.abs(dy) > 1.5) {
              notes.push(
                `horizontal metric satisfied while vertical offset to target.y=${targetY} is ${dy >= 0 ? "+" : ""}${dy} blocks — use arrival.metric="3d" or kind="exact" to require matching Y`
              );
            }
          }
          if (notes.length > 0) {
            return `${base}; note: ${notes.join("; ")}`;
          }
        }
        return base;
      })(),
    });
  }

  function buildExplore(
    intent: FrozenExploreIntent,
    state: RunState,
    status: MinecraftExploreStatus,
    stopReason: string,
    relay?: MinecraftNavigationVec3,
    cliff?: string,
    openings?: string,
    doorway?: string,
    enclosed?: string,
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
    let detail = formatStopDetail(status, stopReason, state, used, intent);
    const geometryStop = status === "BLOCKED" && (stopReason === "no_path_geometry" || stopReason === "blocked");
    if (geometryStop || cliff !== undefined) {
      detail = withProtectedOrMissingEditHint(
        detail,
        intent.editAuthorization !== null || !geometryStop,
        cliff,
        doorway
      );
    }
    const { nearestCorridorEntry, nearestShaftEntry } = resolveNearbyEntryFacts(state, status, feet);
    const blockerKind = classifyBlockerKind({
      status,
      stopReason,
      detail,
      state,
      remaining: Math.max(0, intent.distance - projection.along),
      ...(cliff === undefined ? {} : { cliff }),
      ...(doorway === undefined ? {} : { doorway }),
    });
    return Object.freeze({
      ...(blockerKind === undefined ? {} : { blockerKind }),
      ...(doorway === undefined ? {} : { nearbyDoorway: doorway }),
      ...(nearestCorridorEntry === undefined ? {} : { nearestCorridorEntry }),
      ...(nearestShaftEntry === undefined ? {} : { nearestShaftEntry }),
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
      maxAscent: intent.maxAscent,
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
        insertedCells: state.insertedCells,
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
      summary: `explore_toward ${status} (${stopReason}); along=${round2(projection.along)}/${intent.distance}; lateral=${round2(projection.lateral)}/${intent.maxLateral}; newCells=${state.insertedCells}${state.insertedCells === 0 && (projection.along >= 8 || state.segments.length >= 2) ? " (route stayed within previously observed area)" : ""}; segments=${state.segments.length}${doorway === undefined ? "" : `; nearbyDoorway=${doorway}`}${state.editsUsed > 0 ? `; edits=${state.editsUsed}` : ""}${relay === undefined ? "" : `; nearbyFrontierRelay=${formatCell(relay)} (visited)`}${openings === undefined ? "" : `; nearbyObservedOpenings=${openings}`}${enclosed === undefined ? "" : `; ${enclosed}`}${detail}`,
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
      editsUsed: state.editsUsed,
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
        readonly editsUsed: number;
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
        editsUsed: 0,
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
    return { ok: true, limits, used: record.used, editsUsed: record.editsUsed, scope: record.scope };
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
    stopReason: string,
    detail?: string
  ): MinecraftExploreResult {
    let limits = DEFAULT_NAVIGATION_LIMITS;
    try {
      limits = resolveNavigationLimits(request.budget);
    } catch {
      // Validation reports the bad budget separately.
    }
    const state = blankState(intentKeyOf(intent), null, limits, EMPTY_NAVIGATION_USAGE);
    if (detail !== undefined && detail.length > 0) {
      state.lastStopDetail = truncateDetail(detail);
      state.diagnostics.push(detail);
    }
    return buildExplore(intent, state, status, stopReason);
  }

  function blankState(
    intentKey: string,
    scope: MinecraftNavigationScope | null,
    limits: MinecraftNavigationLimits,
    used: MinecraftNavigationUsage,
    editsUsed = 0
  ): RunState {
    return {
      intentKey,
      scope,
      limits,
      used,
      route: null,
      routeIsComplete: false,
      prefixTransitions: null,
      shaftWaypoints: null,
      shaftWaypointIndex: 0,
      relayBucketKeys: null,
      relaySource: null,
      relayAttempted: false,
      prefixCorridorPrewarmChecked: false,
      preservedRelayToolRefusal: null,
      corridorOscillationReplanned: false,
      corridorBlockedReplans: 0,
      editAssistActive: false,
      runStartedAt: now(),
      trace: [],
      segments: [],
      actions: [],
      captureIds: [],
      searchRuns: [],
      diagnostics: [],
      lastMeasure: null,
      lastSettleUnresolved: false,
      startPose: null,
      entryHeldDigTool: null,
      mainInventoryToolMoved: false,
      changedCells: 0,
      insertedCells: 0,
      changedSections: 0,
      lastSighting: null,
      lastFrontier: null,
      frontierBoundaries: [],
      pendingFrontier: null,
      frontierObservationKeys: new Set<string>(),
      triedFrontierKeys: new Set<string>(),
      displacementUnknown: false,
      lastIngestedCaptureId: null,
      bestGoalProgress: null,
      segmentsSinceProgress: 0,
      feetTargetOffsetChecked: false,
      standingTarget: null,
      exactAlignmentAttempts: 0,
      lastStopDetail: null,
      lastEditDiagnostic: null,
      lastSearch: null,
      cellCenteringAttempts: new Map<string, number>(),
      failedTransitions: new Map<string, MinecraftRouteTransitionAvoidance>(),
      failedStanceCounts: new Map<string, number>(),
      executionReplans: 0,
      staleWalkRetry: null,
      initialRemainingDistance: null,
      nearEndEmitted: false,
      editsUsed,
      triedEditKeys: new Set<string>(),
      // A fresh RunState is created for every travel/explore run. Continuations
      // also start empty, so the trail does not survive across continuation
      // calls; persisting it would require a public continuation field.
      descentTrail: [],
      previousStepDy: 0,
      consecutiveSolidRockDigSteps: 0,
      anchoredNearTargetTried: false,
      nearAnchorChecked: false,
      deepestReachable: null,
      oneWayDrops: 0,
      maxOneWayDrop: 0,
    };
  }

  function maybeEmitNearEnd(
    state: RunState,
    intent: FrozenTravelIntent | FrozenExploreIntent,
    feet: MinecraftNavigationVec3,
    onProgress: ((progress: MinecraftNavigationProgressUpdate) => void) | undefined
  ): void {
    if (onProgress === undefined || state.nearEndEmitted) return;
    if (state.used.segments < 1 && now() - state.runStartedAt < 1_200) return;
    let remaining: number;
    let total: number;
    let label: string;
    if (intent.kind === "travel") {
      remaining = travelRemaining(intent, feet);
      total = state.initialRemainingDistance ?? remaining;
      label = "travel_to";
    } else {
      const projection = project(intent.origin, intent.bearing, feet);
      remaining = Math.max(0, intent.distance - projection.along);
      total = intent.distance;
      label = `explore_toward ${intent.direction}`;
    }
    if (remaining <= 0.5 || total < 8) return;
    const fraction = Math.max(0, Math.min(0.99, (total - remaining) / total));
    const nearByFraction = fraction >= 0.75;
    const nearByDistance = fraction >= 0.5 && remaining <= 5;
    if (!nearByFraction && !nearByDistance) return;
    state.nearEndEmitted = true;
    const pct = Math.round(fraction * 100);
    try {
      onProgress(
        Object.freeze({
          stage: "near_end",
          fraction: round2(fraction),
          remainingDistance: round2(remaining),
          travelledDistance: round2(state.used.distance),
          position: copyVec(feet),
          summary: `${label} is nearing completion (${pct}%, ~${round2(remaining)} blocks remaining near (${Math.floor(feet.x)}, ${Math.floor(feet.y)}, ${Math.floor(feet.z)}))`,
        })
      );
    } catch {
      // Progress observation must never abort or alter navigation execution.
    }
  }

  function activeGuard(): boolean {
    if (active === null) return false;
    busyRejections += 1;
    return true;
  }

  const SEARCH_BUDGET_STOP_REASONS: Readonly<Record<string, string>> = Object.freeze({
    reads: "maxSurfaceReads",
    nodes: "maxSearchNodes",
    edges: "maxSearchEdges",
    sections: "maxSections",
  });

  function searchBudgetStopReason(
    result: MinecraftRouteSearchResult,
    state: RunState
  ): string {
    if (result.budget === "time") {
      return scheduleRemaining(state) <= 0
        ? "maxWallTimeMs"
        : "search_budget";
    }
    return (
      (result.budget !== null ? SEARCH_BUDGET_STOP_REASONS[result.budget] : undefined) ??
      exhaustedSearchField(state.limits, state.used) ??
      "search_budget"
    );
  }

  function stopFromSearch(
    result: MinecraftRouteSearchResult,
    state: RunState
  ): { readonly status: MinecraftTravelStatus | MinecraftExploreStatus; readonly reason: string } {
    switch (result.status) {
      case "INSUFFICIENT_EVIDENCE":
        return { status: "INSUFFICIENT_EVIDENCE", reason: "insufficient_evidence" };
      case "NO_PATH_IN_MEMORY":
        return { status: "NO_PATH", reason: "no_path_geometry" };
      case "UNSUPPORTED":
        return { status: "BLOCKED", reason: "unsupported_route" };
      case "BUDGET_EXHAUSTED":
        return { status: "BUDGET_EXHAUSTED", reason: searchBudgetStopReason(result, state) };
      case "CANCELLED":
        return { status: "CANCELLED", reason: "cancelled" };
      case "INVALIDATED":
        return { status: "NO_PATH", reason: "invalidated" };
      case "FOUND":
        return { status: "PARTIAL", reason: "unexpected_found" };
    }
  }

  /**
   * A short-range `INSUFFICIENT_EVIDENCE` may really be a local wall: the
   * search only lacked evidence beyond a farther unobserved frontier. When a
   * solid blocker is nearer than every unobserved boundary, report geometric
   * blockage so the caller is not told to keep gathering evidence.
   */
  function shortRangeGeometricBlockage(
    state: RunState,
    search: MinecraftRouteSearchResult,
    feet: MinecraftNavigationVec3,
    target: MinecraftNavigationVec3
  ): string | null {
    if (distance3d(feet, target) > 16) return null;
    const blocked = search.boundaries.filter(
      (boundary) => boundary.status === "BLOCKED" && SOLID_OBSTRUCTION.test(boundary.reason)
    );
    if (blocked.length === 0) return null;
    const blockedDistances = blocked.map((boundary) => distance3d(feet, boundary.to));
    const blockedDistance = Math.min(...blockedDistances);
    const unobserved = search.boundaries.filter(
      (boundary) =>
        boundary.status === "UNKNOWN" ||
        boundary.status === "STALE" ||
        boundary.status === "INCOMPLETE"
    );
    if (unobserved.length === 0) return null;
    const unobservedDistance = Math.min(
      ...unobserved.map((boundary) => distance3d(feet, boundary.to))
    );
    if (unobservedDistance <= blockedDistance + LOCAL_WALL_EVIDENCE_MARGIN) return null;
    // Only a genuinely sealed local area is geometric blockage. An observed
    // open neighbor is a local exit the search may still use.
    const fx = Math.floor(feet.x);
    const fy = Math.floor(feet.y);
    const fz = Math.floor(feet.z);
    const neighbors = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
    const localCells = neighbors.flatMap(([dx, dz]) => [
      { x: fx + dx, y: fy, z: fz + dz },
      { x: fx + dx, y: fy + 1, z: fz + dz },
    ]);
    if (state.limits.maxSurfaceReads - state.used.surfaceReads < localCells.length) {
      return null;
    }
    charge(state, { surfaceReads: localCells.length });
    const localNames = readObservedBlockNames(body, localCells);
    for (const [dx, dz] of neighbors) {
      const feetName = localNames.get(formatCell({ x: fx + dx, y: fy, z: fz + dz }));
      const headName = localNames.get(formatCell({ x: fx + dx, y: fy + 1, z: fz + dz }));
      // Unknown geometry cannot prove every exit is closed.
      if (feetName === undefined || headName === undefined) return null;
      // Any non-support cell (air, fluid, torch, ...) is a possible exit.
      if (NON_SUPPORT_BLOCKS.has(feetName.replace(/^minecraft:/, "")) &&
          NON_SUPPORT_BLOCKS.has(headName.replace(/^minecraft:/, ""))) return null;
    }
    const nearest = blocked[blockedDistances.indexOf(blockedDistance)]!;
    return truncateDetail(
      `${nearest.reason} ${formatStep(nearest)} (local geometric blockage; nearest unobserved boundary ${round2(unobservedDistance)}m away is farther than the ${round2(blockedDistance)}m wall)`
    );
  }

  function travelSearchBudgetDetail(
    stopReason: string,
    search: MinecraftRouteSearchResult | null,
    feet: MinecraftNavigationVec3,
    target: MinecraftNavigationVec3,
    targetDiag: string | null,
    diagnostics?: readonly string[]
  ): string | null {
    const prefix = search?.prefix;
    const endpoint = prefix && !prefix.atStart ? prefix.endpoint : feet;
    const details: string[] = targetDiag === null ? [] : [targetDiag];
    if (stopReason !== "maxSearchEdges") {
      if (
        search?.status === "BUDGET_EXHAUSTED" &&
        search.reason.length > 0 &&
        search.reason !== "edges" &&
        search.reason !== "budget_exhausted" &&
        !/\bBLOCKED:/.test(search.reason)
      ) {
        const reason = targetDiag === null ? search.reason : search.reason.replace(targetDiag, "");
        for (const part of reason.split(/;\s*/)) {
          if (part.length > 0) details.push(part);
        }
      }
    }
    if (
      search?.status === "BUDGET_EXHAUSTED" &&
      Math.abs(target.y - endpoint.y) <= 4 &&
      (stopReason === "maxSearchEdges" || (stopReason === "search_budget" && targetDiag === null))
    ) {
      const blocked = selectBlockedBoundary(search, feet);
      if (
        blocked !== undefined &&
        Math.abs(Math.floor(blocked.from.x) - Math.floor(endpoint.x)) <= 1 &&
        Math.abs(Math.floor(blocked.from.y) - Math.floor(endpoint.y)) <= 1 &&
        Math.abs(Math.floor(blocked.from.z) - Math.floor(endpoint.z)) <= 1
      ) {
        details.push(
          `BLOCKED: ${blocked.reason}${missingSupportNote(blocked)} ${formatStep(blocked)}`
        );
      }
    }
    if (diagnostics !== undefined) {
      for (let i = diagnostics.length - 1; i >= 0; i -= 1) {
        const entry = diagnostics[i]!;
        if (entry.startsWith("skipped downward partial prefix") || entry.startsWith("skipped upward partial prefix")) {
          details.push(entry);
          break;
        }
      }
    }
    if (stopReason !== "maxSearchEdges" && !targetDiag?.startsWith("TARGET_REACH_UNREACHABLE:")) {
      details.push(
        `SEARCH_HORIZON: search exhausted ${stopReason} before reaching target (corridor is not proven blocked; try a closer intermediate waypoint)`
      );
    }
    if (prefix && !prefix.atStart) {
      details.push(
        `closestReachable=(${round2(endpoint.x)},${round2(endpoint.y)},${round2(endpoint.z)}) rem=${round2(prefix.distanceToTarget)}`
      );
    }
    return details.length > 0 ? truncateDetail(details.join("; ")) : null;
  }

  /**
   * Resolves a measured corridor relay sequence. The plan is a routing hint
   * over traversed buckets; real voxel A* still verifies every segment.
   *
   * `CorridorLattice.resolveCorridorRelays` may return a truncated prefix
   * ending before a blocked bucket when no complete corridor exists. A
   * truncated prefix (final bucket outside the ±2 target snap window) is
   * rejected if it fails to bring the body closer to `to`, or if it leaves
   * > `MAX_NO_PATH_PREFIX_REMAINING_DISTANCE` remaining without `allowFrontier`.
   */
  function resolveCorridorRelayPlan(
    state: RunState,
    from: MinecraftNavigationVec3,
    to: MinecraftNavigationVec3,
    allowFrontier = false
  ): MinecraftCorridorRelayPlan | null {
    if (typeof spatial.resolveCorridorRelays !== "function") return null;
    const dim = state.scope?.dimension ?? body.readEnvironmentIdentity().dimension;
    // Land travel modes (`walk`/`step`/`drop`/`jump`) never swim; keep fluid
    // buckets excluded from corridor relay suggestions.
    const plan = spatial.resolveCorridorRelays({ dim, from, to, allowFluid: false });
    // A single-bucket plan (`start === goal`) proves no measured route; it must
    // not suppress a real obstruction hint or replace the delegated target.
    if (plan === null || plan.totalHops < 1 || plan.waypoints.length < 2) {
      return null;
    }
    const lastWaypoint = plan.waypoints[plan.waypoints.length - 1]!;
    const lastBucketKey = plan.bucketKeys[plan.bucketKeys.length - 1];
    const parsedBucket = (() => {
      if (lastBucketKey === undefined) return null;
      const bodyPart = lastBucketKey.includes("|")
        ? lastBucketKey.slice(lastBucketKey.indexOf("|") + 1)
        : lastBucketKey;
      const parts = bodyPart.split(",");
      if (parts.length !== 3) return null;
      const bx = Number(parts[0]);
      const by = Number(parts[1]);
      const bz = Number(parts[2]);
      return Number.isInteger(bx) && Number.isInteger(by) && Number.isInteger(bz)
        ? { bx, by, bz }
        : null;
    })();
    const lastBucket =
      parsedBucket ??
      corridorBucketCoords({
        x: Math.floor(lastWaypoint.x),
        y: Math.floor(lastWaypoint.y),
        z: Math.floor(lastWaypoint.z),
      });
    const toBucket = corridorBucketCoords({
      x: Math.floor(to.x),
      y: Math.floor(to.y),
      z: Math.floor(to.z),
    });
    const isTruncatedPrefix =
      Math.max(
        Math.abs(lastBucket.bx - toBucket.bx),
        Math.abs(lastBucket.by - toBucket.by),
        Math.abs(lastBucket.bz - toBucket.bz)
      ) > 2;
    if (isTruncatedPrefix) {
      const startRemaining = distance3d(from, to);
      const endRemaining = distance3d(lastWaypoint, to);
      if (endRemaining >= startRemaining - 1) {
        state.diagnostics.push(
          `skipped regressive truncated corridor prefix ending at ${formatCell(lastWaypoint)} (endRemaining=${round2(endRemaining)}m >= startRemaining=${round2(startRemaining)}m)`
        );
        return null;
      }
      if (!allowFrontier && endRemaining > MAX_NO_PATH_PREFIX_REMAINING_DISTANCE) {
        state.diagnostics.push(
          `skipped dead-end truncated corridor prefix ending at ${formatCell(lastWaypoint)} leaving ${round2(endRemaining)}m remaining`
        );
        return null;
      }
    }
    return plan;
  }

  /**
   * Resolves corridor relays after pre-warming up to `MAX_CORRIDOR_PREWARM_SECTIONS`
   * sections covering the candidate waypoints so `resolveStandableWaypoint`
   * validates relays against committed voxels instead of unloaded sections.
   */
  async function prepareAndResolveCorridorRelayPlan(
    state: RunState,
    from: MinecraftNavigationVec3,
    to: MinecraftNavigationVec3,
    allowFrontier: boolean,
    signal: AbortSignal
  ): Promise<MinecraftCorridorRelayPlan | null> {
    const initial = resolveCorridorRelayPlan(state, from, to, allowFrontier);
    if (initial === null || typeof spatial.prepareRouteSections !== "function") {
      return initial;
    }
    const remainingCap = Math.min(
      MAX_CORRIDOR_PREWARM_SECTIONS,
      Math.max(0, state.limits.maxSections - state.used.sectionsPrepared)
    );
    if (remainingCap <= 0) return initial;
    const dim = state.scope?.dimension ?? body.readEnvironmentIdentity().dimension;
    const sections = new Map<string, MinecraftRouteSectionKey>();
    for (const wp of initial.waypoints) {
      const cx = Math.floor(wp.x / 16);
      const cz = Math.floor(wp.z / 16);
      for (const y of [wp.y - 1, wp.y, wp.y + 1]) {
        const sy = Math.floor(y / 16);
        const key = `${cx},${sy},${cz}`;
        if (!sections.has(key)) {
          sections.set(key, { dim, cx, cz, sy });
          if (sections.size >= remainingCap) break;
        }
      }
      if (sections.size >= remainingCap) break;
    }
    if (sections.size === 0) return initial;
    const prep = await spatial.prepareRouteSections([...sections.values()], signal);
    assertDispatchAllowed(state, signal);
    const newlyPrepared = Math.max(0, prep.prepared - prep.alreadyResident);
    if (newlyPrepared > 0) {
      charge(state, { sectionsPrepared: newlyPrepared });
      return resolveCorridorRelayPlan(state, from, to, allowFrontier);
    }
    return initial;
  }

  function findAdjacentCorridorBridge(
    state: RunState,
    feet: MinecraftNavigationVec3,
    target: MinecraftNavigationVec3,
    allowFrontier: boolean
  ): {
    readonly entry: MinecraftNavigationVec3;
    readonly plan: MinecraftCorridorRelayPlan;
    readonly key: string;
  } | null {
    if (
      typeof spatial.queryNearestCorridor !== "function" ||
      typeof spatial.resolveCorridorRelays !== "function"
    ) {
      return null;
    }
    const dim = state.scope?.dimension ?? body.readEnvironmentIdentity().dimension;
    const fx = Math.floor(feet.x);
    const fy = Math.floor(feet.y);
    const fz = Math.floor(feet.z);
    const seen = new Set<string>();
    const candidates: Array<{ readonly point: MinecraftBlockPosition; readonly dist: number }> = [];
    for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2]] as const) {
      const hit = spatial.queryNearestCorridor({
        dim,
        target: { x: fx + dx, y: fy, z: fz + dz },
        maxRadius: 1.99,
      });
      if (hit === null) continue;
      const p = hit.nearestPoint;
      if (p.x === fx && p.y === fy && p.z === fz) continue;
      if (Math.abs(p.y - fy) > 1) continue;
      const dist = Math.hypot(p.x - fx, p.y - fy, p.z - fz);
      if (dist > 3) continue;
      const ptKey = `${p.x},${p.y},${p.z}`;
      if (seen.has(ptKey)) continue;
      seen.add(ptKey);
      candidates.push({ point: p, dist });
    }
    const currentRemaining = distance3d(feet, target);
    const feetBucket = corridorBucketCoords({ x: fx, y: fy, z: fz });
    const feetBucketKey = `${corridorRelayDimension(state)}|${feetBucket.bx},${feetBucket.by},${feetBucket.bz}`;
    candidates.sort((a, b) => a.dist - b.dist);
    for (const candidate of candidates) {
      const { x, y, z } = candidate.point;
      const key = `bridge:${fx},${fy},${fz}->${x},${y},${z}`;
      if (state.triedEditKeys.has(key)) continue;
      const entry = vec(x + 0.5, y, z + 0.5);
      const plan = resolveCorridorRelayPlan(state, entry, target, allowFrontier);
      if (plan === null) continue;
      if (plan.bucketKeys.includes(feetBucketKey)) continue;
      const planEnd = plan.waypoints[plan.waypoints.length - 1]!;
      if (distance3d(planEnd, target) >= currentRemaining - 1) continue;
      return { entry, plan, key };
    }
    return null;
  }

  function applyCorridorRelayPlan(
    state: RunState,
    plan: MinecraftCorridorRelayPlan
  ): void {
    state.shaftWaypoints = plan.waypoints;
    state.relayBucketKeys = plan.bucketKeys;
    state.relaySource = "corridor";
    state.shaftWaypointIndex = 0;
  }

  function applyShaftRelayWaypoints(
    state: RunState,
    waypoints: readonly MinecraftNavigationVec3[]
  ): void {
    state.shaftWaypoints = waypoints;
    state.relayBucketKeys = null;
    state.relaySource = "shaft";
    state.shaftWaypointIndex = 0;
  }

  /** The corridor lattice keys per bare dimension name. */
  function corridorRelayDimension(state: RunState): string {
    const raw = state.scope?.dimension ?? body.readEnvironmentIdentity().dimension;
    return raw.trim().toLowerCase().replace(/^minecraft:/, "");
  }

  /** True when the relay waypoint body cells are an observed door/gate. */
  function relayWaypointIsDoorway(waypoint: MinecraftNavigationVec3): boolean {
    if (typeof body.readBlocks !== "function") return false;
    const cell = vec(
      Math.floor(waypoint.x),
      feetCellY(waypoint.y),
      Math.floor(waypoint.z)
    );
    try {
      const { facts } = body.readBlocks([
        cell,
        vec(cell.x, cell.y + 1, cell.z),
      ]);
      return facts.some(
        (fact) =>
          fact.status === "observed" &&
          fact.block !== null &&
          DOORWAY_BLOCK.test(fact.block)
      );
    } catch {
      return false;
    }
  }

  /**
   * Reports the failed directed bucket pair around one unreachable corridor
   * relay so the lattice can cool or clear it. A closed door/gate preserves the
   * doorway bit; only geometry failures clear it after a second report. `search`
   * is null when the report comes from a stalled plan (route oscillation) rather
   * than a failed search.
   */
  function reportCorridorBlockedSegment(
    state: RunState,
    waypoint: MinecraftNavigationVec3,
    search: MinecraftRouteSearchResult | null
  ): void {
    const reportBlocked = spatial.reportCorridorSegmentBlocked;
    if (typeof reportBlocked !== "function") return;
    const keys = state.relayBucketKeys;
    if (keys === null || keys.length < 2) return;
    const dim = corridorRelayDimension(state);
    const bucket = corridorBucketCoords({
      x: Math.floor(waypoint.x),
      y: Math.floor(waypoint.y),
      z: Math.floor(waypoint.z),
    });
    let index = keys.indexOf(corridorBucketKey(dim, bucket.bx, bucket.by, bucket.bz));
    if (index < 0) {
      // A recovered stair waypoint can sit one block lower than the measured
      // bucket anchor, so the same bucket is keyed at by + 1.
      index = keys.indexOf(corridorBucketKey(dim, bucket.bx, bucket.by + 1, bucket.bz));
    }
    if (index < 0) return;
    const fromBucketKey = index > 0 ? keys[index - 1]! : keys[index]!;
    const toBucketKey = index > 0 ? keys[index]! : keys[index + 1]!;
    const closedDoorInSearch = search !== null && search.boundaries.some(
      (boundary) =>
        boundary.status === "BLOCKED" &&
        (/_(?:door|fence_gate|trapdoor)\b/i.test(boundary.reason) ||
          /\bclosed (?:door|gate)\b/i.test(boundary.reason))
    );
    const doorway = closedDoorInSearch || relayWaypointIsDoorway(waypoint);
    const reason = doorway
      ? "door_closed"
      : search !== null && search.status === "BUDGET_EXHAUSTED"
        ? "budget_exhausted"
        : "blocked_geometry";
    const reportEdge = (fromKey: string, toKey: string, clearImmediately: boolean): void => {
      reportBlocked({
        dim,
        fromBucketKey: fromKey,
        toBucketKey: toKey,
        reason,
      });
      if (clearImmediately) {
        reportBlocked({
          dim,
          fromBucketKey: fromKey,
          toBucketKey: toKey,
          reason,
        });
      }
    };
    // A FOUND detour rejected by the single-hop maze guard proves the coarse
    // corridor edge crosses a solid wall; clear it immediately (2nd strike) so
    // it cannot resurrect after cooldown or restart.
    const confirmedPhantomDetour = !doorway && search !== null && search.status === "FOUND";
    reportEdge(fromBucketKey, toBucketKey, confirmedPhantomDetour);
    if (confirmedPhantomDetour && state.lastMeasure?.feet != null) {
      const feetBucket = corridorBucketCoords({
        x: Math.floor(state.lastMeasure.feet.x),
        y: Math.floor(state.lastMeasure.feet.y),
        z: Math.floor(state.lastMeasure.feet.z),
      });
      const startIndex = keys.indexOf(corridorBucketKey(dim, feetBucket.bx, feetBucket.by, feetBucket.bz));
      if (startIndex >= 0 && startIndex < index - 1 && index - startIndex <= 4) {
        for (let i = startIndex; i < index - 1; i += 1) {
          reportEdge(keys[i]!, keys[i + 1]!, true);
        }
      }
    }
  }

  async function runLoop(
    state: RunState,
    delegatedIntent: FrozenTravelIntent | FrozenExploreIntent,
    controller: AbortController,
    onProgress?: (progress: MinecraftNavigationProgressUpdate) => void,
    stopOnHostileDistance?: number
  ): Promise<void> {
    const signal = controller.signal;
    let unreachableShaftWaypoints = 0;
    let hostileWatch: HostileApproachWatch | null | undefined;
    for (;;) {
      state.lastStopDetail = null;
      if (signal.aborted) {
        throw new NavigationStop("cancelled", active?.reason ?? "cancelled");
      }
      if (state.scope !== null && scopeChanged(state.scope)) {
        throw new NavigationStop("scope_changed", "scope_changed");
      }
      if (unresolved !== null) {
        throw new NavigationStop("blocked", "unknown_recovery_required");
      }
      if (state.staleWalkRetry === "pending") {
        const settleMs = Math.min(STALE_WALK_SETTLE_MS, scheduleRemaining(state));
        if (settleMs > 0) {
          await sleep(settleMs, signal);
          if (signal.aborted) {
            throw new NavigationStop("cancelled", active?.reason ?? "cancelled");
          }
        }
      }
      let measured = measureNow();
      if (measured === null) {
        throw new NavigationStop("unavailable", "measure_unavailable");
      }
      const editAuth = delegatedIntent.editAuthorization;
      if (state.startPose === null && editAuth?.dig && editAuth.tool === undefined) {
        const held = heldItemOf(measured.snapshot);
        if (held.known && held.item !== null &&
            /_(pickaxe|axe|shovel|hoe)$|^shears$/.test(held.item.name.replace(/^minecraft:/, ""))) {
          state.entryHeldDigTool = held.item.name;
        }
      }
      let settledThisIteration = false;
      const maybeSettleAirborne = async (
        current: { snapshot: MinecraftObservationSnapshot; measure: MinecraftNavigationMeasure }
      ): Promise<{ snapshot: MinecraftObservationSnapshot; measure: MinecraftNavigationMeasure }> => {
        const unsupportedStance =
          current.measure.onGround === true &&
          isMeasuredOverOpenAir(current.measure.feet, current.snapshot);
        const needsSettle = current.measure.onGround === false || unsupportedStance;
        if (!needsSettle) {
          state.lastSettleUnresolved = false;
          return current;
        }
        if (
          settledThisIteration ||
          delegatedIntent.kind !== "travel" ||
          state.lastSettleUnresolved ||
          state.lastMeasure?.onGround === false ||
          isInFluid(current.snapshot)
        ) {
          return current;
        }
        settledThisIteration = true;
        const settled = await measureAfterMovement(state, signal);
        assertScopeAndSignal(state, signal);
        if (settled === null) {
          throw new NavigationStop("unavailable", "measure_unavailable");
        }
        return settled;
      };
      measured = await maybeSettleAirborne(measured);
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
        measured = await maybeSettleAirborne(refreshed);
      }
      state.lastMeasure = measured.measure;
      const mounted = vehicleOf(measured.snapshot);
      if (mounted.riding === true) {
        const vehicleLabel =
          mounted.vehicle === null
            ? "vehicle"
            : `${mounted.vehicle.name ?? mounted.vehicle.type ?? "vehicle"}#${mounted.vehicle.entityId}`;
        const toolName = delegatedIntent.kind === "travel" ? "move.travel_to" : "move.explore_toward";
        state.lastStopDetail = truncateDetail(
          `body is riding ${vehicleLabel}; call vehicle.dismount before ${toolName} or use vehicle.drive`
        );
        throw new NavigationStop("blocked", "riding");
      }
      if (hostileWatch === undefined) {
        hostileWatch = createHostileApproachWatch(stopOnHostileDistance, measured.snapshot);
      }
      if (hostileWatch !== null) {
        const hostileHit = hostileWatch.check(measured.snapshot);
        if (hostileHit !== null) {
          state.lastStopDetail = truncateDetail(
            `observed approaching hostile ${hostileHit.summary} (within stopOnHostileDistance=${hostileWatch.maxDistance}m)`
          );
          throw new NavigationStop("stopped", "observed_hostile");
        }
      }
      const feet = measured.measure.feet!;
      let intent = delegatedIntent.kind === "travel"
        ? withStandingTarget(delegatedIntent, state.standingTarget)
        : delegatedIntent;
      if (state.startPose === null) {
        state.startPose = measured.measure.feet;
        state.trace.push(copyVec(measured.measure.feet!));
        if (intent.kind === "travel") {
          state.initialRemainingDistance = travelRemaining(
            intent,
            measured.measure.feet!
          );
        }
      }
      const exploreCorridor: ExploreCorridor | undefined =
        intent.kind === "explore"
          ? Object.freeze({
              origin: intent.origin,
              bearing: intent.bearing,
              maxLateral: intent.maxLateral,
              distance: intent.distance,
              maxDescent: intent.maxDescent,
              maxAscent: intent.maxAscent,
            })
          : undefined;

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
        if (intent.maxAscent !== null && feet.y - intent.origin.y > intent.maxAscent) {
          throw new NavigationStop("stopped", "ascent_limit");
        }
        if (
          projection.along >= intent.distance - EXPLORE_DISTANCE_TOLERANCE &&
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

      // The segment budget blocks only the next segment. An arrival above
      // still wins, and a retained candidate is verified/executed without a
      // new search.
      if (state.used.segments >= state.limits.maxSegments) {
        throw new NavigationStop("budget", "maxSegments");
      }

      // A local fractional exact target gets one verified continuous
      // alignment step instead of a route search. The step is aimed at the
      // exact target and still covered by the live walk evidence gate.
      let alignmentPoint = intent.kind === "travel" ? exactAlignmentPoint(intent, feet) : null;
      const exactFeet = intent.kind === "travel" && intent.target.kind === "feet" && intent.arrival.kind === "exact";
      if (alignmentPoint !== null && intent.kind === "travel" &&
          state.shaftWaypoints?.[state.shaftWaypointIndex] === undefined) {
        const priorTarget = state.standingTarget;
        const blocker = checkExactTarget(state, intent, feet);
        if (priorTarget !== state.standingTarget) continue;
        if (blocker != null) {
          state.lastStopDetail = blocker;
          if (intent.arrival.allowFrontier !== true) throw new NavigationStop("NO_PATH", "no_path_geometry");
          alignmentPoint = null;
        }
      }
      if (alignmentPoint !== null) {
        if (state.exactAlignmentAttempts >= MAX_EXACT_ALIGNMENT_ATTEMPTS) {
          throw new NavigationStop(
            "blocked",
            "exact_alignment_not_converged"
          );
        }
        const alignmentDistance = horizontalDistance(feet, alignmentPoint);
        if (
          state.used.distance + alignmentDistance >
          state.limits.maxDistance + 1e-9
        ) {
          throw new NavigationStop("budget", "maxDistance");
        }
        beginStaleWalkRetry(state);
        state.exactAlignmentAttempts += 1;
        const alignmentPlan: SegmentPlan = Object.freeze({
          kind: "walk",
          direction: null,
          cells: 1,
          delta: vec(0, 0, 0),
          expectedTo: alignmentPoint,
          transitions: Object.freeze([]),
          waypoints: Object.freeze([alignmentPoint]),
        });
        const verification = await verifyPlan(
          state,
          alignmentPlan,
          feet,
          signal,
          null
        );
        if (!verification.ok) {
          state.diagnostics.push(
            `exact alignment invalidated: ${verification.detail}`
          );
          if (
            intent.kind === "travel" &&
            (intent.target.kind === "feet" || intent.target.kind === "cell")
          ) {
            const targetDiag = diagnoseStandingTargetCell(
              intent.target.position,
              feet,
              false,
              intent.target.kind
            );
            if (targetDiag !== null) {
              state.lastStopDetail = truncateDetail(targetDiag);
            }
          }
          throw new NavigationStop("blocked", "exact_alignment_invalidated");
        }
        state.route = null;
        const execution = await executePlan(
          state,
          alignmentPlan,
          feet,
          signal,
          intent
        );
        if (execution === null) continue;
        if (execution.stopReason !== null) {
          if (execution.stopReason === "cancelled") {
            throw new NavigationStop("cancelled", "cancelled");
          }
          if (execution.stopReason === "timeout") {
            throw new NavigationStop("timeout", "action_timeout");
          }
          if (
            intent.kind === "travel" &&
            (intent.target.kind === "feet" || intent.target.kind === "cell")
          ) {
            const targetDiag = diagnoseStandingTargetCell(
              intent.target.position,
              execution.measure?.feet ?? feet,
              false,
              intent.target.kind
            );
            if (targetDiag !== null) {
              state.lastStopDetail = truncateDetail(targetDiag);
            }
          }
          throw new NavigationStop("blocked", execution.stopReason);
        }
        if (execution.measure !== null) {
          state.lastMeasure = execution.measure;
        }
        continue;
      }

      let executableTransitions = takeRetainedTransitions(state, feet);
      if (executableTransitions === null) {
        // The search budget gates new searches, not the execution of a prefix
        // that an earlier search already computed and verified. Resuming it
        // here keeps a long walkable prefix usable after `maxSearchEdges` (or
        // another search resource) runs out mid-route.
        executableTransitions = resumeExhaustedSearchPrefix(state, intent, feet);
      }
      let searchReturnedPrefix = false;
      let chargedStaleRetry = false;
      if (executableTransitions === null) {
        let searchTarget: MinecraftNavigationVec3;
        let searchArrival: RouteSearchArrival;
        let goalMetric: "3d" | "horizontal";
        let shaftWaypoint: MinecraftNavigationVec3 | undefined;
        let delegatedFallback: {
          readonly target: MinecraftNavigationVec3;
          readonly arrival: RouteSearchArrival;
          readonly goalMetric: "3d" | "horizontal";
        } | null = null;
        let usedPendingFrontier = false;
        if (intent.kind === "travel") {
          if (
            !state.feetTargetOffsetChecked &&
            intent.target.kind === "feet" &&
            intent.arrival.kind === "exact" &&
            !intent.allowedModes.includes("walk")
          ) {
            state.feetTargetOffsetChecked = true;
            const targetPosition = intent.target.position;
            const fractional =
              !isIntegralOffset(targetPosition.x, feet.x) ||
              !isIntegralOffset(targetPosition.z, feet.z);
            const localDistance = horizontalDistance(targetPosition, feet);
            if (
              fractional &&
              (localDistance < EXACT_ALIGNMENT_MIN_DISTANCE ||
                localDistance > EXACT_ALIGNMENT_RADIUS ||
                Math.abs(targetPosition.y - feet.y) >
                  EXACT_ALIGNMENT_VERTICAL)
            ) {
              throw new NavigationStop(
                "blocked",
                "unsupported_continuous_feet_target"
              );
            }
          }
          const planned = travelSearchTarget(state, intent, feet);
          const verticalDelta = planned.target.y - feet.y;
          const horizontalDelta = horizontalDistance(feet, planned.target);
          // Proactive relays: long horizontal routes and cross-level shafts.
          // Measured corridors run first so an existing mineshaft/door is used
          // even under `editAuthorization.dig` (editsUsed stays 0).
          if (
            state.shaftWaypoints === null &&
            !state.relayAttempted &&
            (horizontalDelta >= CORRIDOR_RELAY_HORIZONTAL_TRIGGER ||
              Math.abs(verticalDelta) >= SHAFT_RELAY_VERTICAL_TRIGGER)
          ) {
            state.relayAttempted = true;
            const corridorPlan = await prepareAndResolveCorridorRelayPlan(
              state,
              feet,
              planned.target,
              intent.arrival.allowFrontier === true,
              signal
            );
            if (corridorPlan !== null) {
              applyCorridorRelayPlan(state, corridorPlan);
              state.diagnostics.push(
                `corridor relay plan: ${corridorPlan.waypoints.length} waypoint(s) over ${corridorPlan.totalHops} hop(s)`
              );
            } else if (
              Math.abs(verticalDelta) >= SHAFT_RELAY_VERTICAL_TRIGGER &&
              typeof spatial.resolveShaftWaypoints === "function"
            ) {
              applyShaftRelayWaypoints(
                state,
                spatial.resolveShaftWaypoints({
                  dim: state.scope?.dimension ?? body.readEnvironmentIdentity().dimension,
                  from: feet,
                  to: planned.target,
                  maxVerticalStep: 14,
                  ...(verticalDelta < 0 ? { collarDescentStep: 6 } : {}),
                })
              );
            }
          }
          shaftWaypoint = state.shaftWaypoints?.[state.shaftWaypointIndex];
          while (shaftWaypoint !== undefined && (
            (distance3d(feet, shaftWaypoint) <= 2.25 &&
              Math.abs(feet.y - shaftWaypoint.y) <= 1.05) ||
            (horizontalDistance(feet, shaftWaypoint) <= 4.5 && (
              (verticalDelta < -2 && feet.y <= shaftWaypoint.y + 1.05) ||
              (verticalDelta > 2 && feet.y >= shaftWaypoint.y - 1.05)
            ))
          )) {
            state.shaftWaypointIndex += 1;
            shaftWaypoint = state.shaftWaypoints?.[state.shaftWaypointIndex];
            unreachableShaftWaypoints = 0;
          }
          searchTarget = shaftWaypoint ?? planned.target;
          searchArrival = shaftWaypoint === undefined
            ? planned.arrival
            : { kind: "near", radius: 1.5, coordinates: "continuous" };
          goalMetric = shaftWaypoint === undefined ? planned.goalMetric : "3d";
        } else {
          const projection = project(intent.origin, intent.bearing, feet);
          if (state.pendingFrontier !== null) {
            searchTarget = state.pendingFrontier;
            state.pendingFrontier = null;
            usedPendingFrontier = true;
            goalMetric = "3d";
            searchArrival = {
              kind: "near",
              radius: EXPLORE_FRONTIER_ARRIVAL_RADIUS,
              coordinates: "continuous",
            };
          } else {
            const cardinalBearing = intent.bearing.x === 0 || intent.bearing.z === 0;
            const finalReach =
              intent.distance +
              (cardinalBearing
                ? EXPLORE_FINAL_CARDINAL_OFFSET
                : EXPLORE_FINAL_DIAGONAL_OFFSET);
            const stepReach = Math.max(0, projection.along) + MAX_SEGMENT_DISTANCE;
            const targetingFinish = stepReach >= intent.distance - 1e-9;
            const reach = targetingFinish ? finalReach : stepReach;
            const maxLateral = intent.maxLateral;
            const snapLateralAxis = (coord: number, originCoord: number): number => {
              const snapped = Math.floor(coord) + 0.5;
              return Math.abs(snapped - originCoord) <= maxLateral + 1e-9
                ? snapped
                : coord;
            };
            searchTarget = vec(
              intent.bearing.x === 0
                ? snapLateralAxis(feet.x, intent.origin.x)
                : intent.origin.x + intent.bearing.x * reach,
              feet.y,
              intent.bearing.z === 0
                ? snapLateralAxis(feet.z, intent.origin.z)
                : intent.origin.z + intent.bearing.z * reach
            );
            // The reach waypoint's Y is an unobserved elevation estimate; use
            // horizontal arrival so slopes and hills terminate on FOUND instead
            // of exhausting the observed map.
            goalMetric = "horizontal";
            searchArrival = {
              kind: "near",
              radius: targetingFinish
                ? cardinalBearing
                  ? EXPLORE_FINAL_CARDINAL_RADIUS
                  : EXPLORE_FINAL_DIAGONAL_RADIUS
                : EXPLORE_INTERMEDIATE_ARRIVAL_RADIUS,
              coordinates: "continuous",
            };
          }
        }

        assertDispatchAllowed(state, signal);
        let targetBlocker: string | null | undefined;
        if (intent.kind === "travel" && (shaftWaypoint === undefined || exactFeet)) {
          const canRejectOccupiedTarget = intent.editAuthorization === null || exactFeet;
          const withinLiveTargetRange = distance3d(feet, intent.target.position) <= 32;
          const targetChunkObserved =
            withinLiveTargetRange ||
            (typeof spatial.hasObservedChunk === "function" &&
              spatial.hasObservedChunk(
                state.scope?.dimension ?? body.readEnvironmentIdentity().dimension,
                Math.floor(intent.target.position.x / 16),
                Math.floor(intent.target.position.z / 16)
              ));
          const isOccupiedBlocker = (diag: string): boolean =>
            diag.startsWith("TARGET_OCCUPIED:") || diag.startsWith("TARGET_HEADROOM_BLOCKED:");
          if (!targetChunkObserved) {
            // Never probe distant chunks that have no recorded observations in spatial memory.
          } else if (intent.target.kind === "reach-block") {
            if (canRejectOccupiedTarget && withinLiveTargetRange) {
              const reachBlocker = diagnoseReachBlockTarget(intent, feet, true);
              if (reachBlocker !== null) {
                targetBlocker = reachBlocker;
                if (intent.arrival.allowFrontier !== true) {
                  state.lastStopDetail = reachBlocker;
                  throw new NavigationStop("NO_PATH", "no_path_geometry");
                }
              }
            }
          } else if (intent.arrival.kind === "exact") {
            if (canRejectOccupiedTarget) {
              const exactBlocker = checkExactTarget(state, intent, feet);
              if (exactBlocker != null && (withinLiveTargetRange || isOccupiedBlocker(exactBlocker))) {
                targetBlocker = exactBlocker;
              }
            }
          } else if (intent.arrival.kind === "near" && state.standingTarget === null) {
            const observed = resolveStandableNearTarget(intent, feet, true);
            if (observed !== null && "blocker" in observed) {
              if (canRejectOccupiedTarget && (withinLiveTargetRange || isOccupiedBlocker(observed.blocker))) {
                targetBlocker = observed.blocker;
              }
            } else if (observed !== null && "resolved" in observed) {
              if (withinLiveTargetRange) {
                state.standingTarget = observed.resolved;
              }
            } else if (observed !== null) {
              if (!observed.unique) {
                delegatedFallback = { target: searchTarget, arrival: searchArrival, goalMetric };
              }
              searchTarget = observed.anchor;
              searchArrival = { kind: "near", radius: Math.min(0.75, intent.arrival.radius), coordinates: "cell" };
              goalMetric = "3d";
              state.anchoredNearTargetTried = true;
              state.diagnostics.push(`anchored near target to standable ${formatCell(observed.anchor)}`);
            }
          }
        }
        // An exact cell may still yield a measured approach while there is budget to replan.
        if (targetBlocker != null && intent.kind === "travel" && intent.arrival.allowFrontier !== true &&
            (exactFeet || intent.arrival.kind === "near" || state.limits.maxSearchRuns - state.used.searchRuns <= 1 ||
              state.limits.maxSearchEdges - state.used.searchEdges < 32)) {
          state.lastStopDetail = targetBlocker;
          throw new NavigationStop("NO_PATH", "no_path_geometry");
        }
        if (intent.kind === "travel" && shaftWaypoint === undefined && state.standingTarget !== null &&
            intent.target.position !== state.standingTarget) {
          intent = withStandingTarget(intent, state.standingTarget);
          // Let the loop confirm completion with a fresh measurement.
          if (arrivalSatisfied(intent, measured.measure)) continue;
          ({ target: searchTarget, arrival: searchArrival, goalMetric } = travelSearchTarget(state, intent, feet));
        }
        const searchField = exhaustedSearchField(state.limits, state.used);
        if (searchField !== null) {
          if (intent.kind === "travel") {
            const targetDiag = checkStalledTravelTarget(state, intent, feet, true, targetBlocker);
            state.lastStopDetail = travelSearchBudgetDetail(
              searchField, state.lastSearch, feet, intent.target.position, targetDiag, state.diagnostics
            );
          }
          throw new NavigationStop("budget", searchField);
        }
        chargedStaleRetry = beginStaleWalkRetry(state);
        const maxYCap =
          intent.kind === "travel" &&
          intent.editAuthorization !== null &&
          distance3d(feet, searchTarget) <= 8 &&
          Math.abs(searchTarget.y - feet.y) <= 3
            ? Math.ceil(Math.max(feet.y, searchTarget.y)) + 4
            : undefined;
        const corridorRelayNodesCap =
          shaftWaypoint !== undefined && state.relaySource === "corridor"
            ? Math.min(
                CORRIDOR_RELAY_MAX_NODES_CAP,
                Math.max(
                  CORRIDOR_RELAY_MIN_NODES_CAP,
                  Math.ceil(distance3d(feet, searchTarget)) * CORRIDOR_RELAY_NODES_PER_METER
                )
              )
            : undefined;
        let search = await searchRoute(
          state,
          intent,
          searchTarget,
          searchArrival,
          goalMetric,
          exploreCorridor,
          signal,
          {
            maxYCap,
            useLocalBox: true,
            ...(corridorRelayNodesCap === undefined ? {} : { maxNodesCap: corridorRelayNodesCap }),
          }
        );
        state.lastSearch = search;
        assertDispatchAllowed(state, signal);

        // Retry below the temporary descent cap when elevation policy rejected a route.
        // A prefix ending in the valley must gain both horizontal and 3D distance.
        if (
          intent.kind === "travel" &&
          searchTarget.y >= feet.y - 2.05 &&
          search.status !== "FOUND" && search.status !== "CANCELLED" && search.status !== "INVALIDATED" &&
          ((search.status === "NO_PATH_IN_MEMORY" && search.reason === "descent_limit") ||
            search.elevationRejected?.descent === true) &&
          exhaustedSearchField(state.limits, state.used) === null
        ) {
          const unconstrained = await searchRoute(
            state,
            intent,
            searchTarget,
            searchArrival,
            goalMetric,
            exploreCorridor,
            signal,
            { ignoreTravelDescentLimit: true, ...(maxYCap === undefined ? {} : { maxYCap }) }
          );
          assertDispatchAllowed(state, signal);
          const prefix = unconstrained.prefix;
          let progressingDescentPrefix = false;
          if (prefix !== null && !prefix.atStart && prefix.transitions.length > 0) {
            const remaining = prefixRemainingDistance(prefix, searchTarget);
            const minY = Math.min(feet.y, searchTarget.y);
            const relief = travelPrefixRelief(feet, searchTarget, prefix.endpoint, remaining);
            // Preserve short staircases that regain the nominal floor before the prefix ends.
            const aboveFloor = prefix.endpoint.y >= minY - 0.5 &&
              remaining < distance3d(feet, searchTarget) - 1;
            progressingDescentPrefix = aboveFloor || (relief > 0 && prefix.endpoint.y >= minY - relief);
          }
          if (unconstrained.status === "FOUND" || progressingDescentPrefix) {
            search = unconstrained;
            state.lastSearch = search;
          }
        }

        if (search.status === "CANCELLED") {
          // `stopFromSearch` returns the travel-facing uppercase status; the
          // explore loop's NavigationStop vocabulary is lowercase.
          throw new NavigationStop("cancelled", "cancelled");
        }
        if (search.status === "INVALIDATED" && shaftWaypoint === undefined) {
          state.diagnostics.push("search candidate was invalidated; bounded re-search");
          if (!chargedStaleRetry) charge(state, { replans: 1 });
          if (state.used.replans >= state.limits.maxReplans) {
            throw new NavigationStop("budget", "maxReplans");
          }
          continue;
        }
        // The spatial owner can resolve a surface outside live sampling range.
        const endpoint = search.status === "FOUND" && search.evidenceMode === "current"
          ? search.points.at(-1) : undefined;
        if (endpoint !== undefined && intent.kind === "travel" && shaftWaypoint === undefined &&
            intent.arrival.kind !== "reach-block" && intent.target.kind !== "reach-block" &&
            state.standingTarget === null) {
          const { kind, position } = intent.target;
          const deltaY = Math.abs(endpoint.y - position.y);
          const sameColumn = Math.floor(endpoint.x) === Math.floor(position.x) &&
            Math.floor(endpoint.z) === Math.floor(position.z);
          const partialSurface = !Number.isInteger(endpoint.y) && deltaY <= TARGET_SURFACE_Y_RANGE;
          const supportedHeight = kind === "cell"
            ? partialSurface || Math.floor(endpoint.y) === Math.floor(position.y) ||
              (intent.arrival.kind === "exact" && endpoint.y === Math.floor(position.y) + 1)
            : Number.isInteger(position.y) && partialSurface &&
              (intent.arrival.kind === "exact" || intent.arrival.metric === "horizontal" ||
                deltaY <= Math.max(FEET_CELL_SURFACE_TOLERANCE, intent.arrival.radius) + 1e-6);
          if (sameColumn && deltaY > 0 && supportedHeight) {
            const alignedCorner = kind === "feet" && Number.isInteger(position.x) && Number.isInteger(position.z) &&
              intent.arrival.kind === "near" && intent.arrival.radius >= FEET_CELL_ALIGNMENT_RADIUS;
            state.standingTarget = vec(
              alignedCorner ? endpoint.x : position.x,
              endpoint.y,
              alignedCorner ? endpoint.z : position.z
            );
            intent = withStandingTarget(intent, state.standingTarget);
            // Search can suspend while the body moves. Re-enter the loop before completing.
            if (arrivalSatisfied(intent, measured.measure)) continue;
          }
        }
        executableTransitions = intent.kind === "travel"
          ? travelSearchTransitions(
              search,
              feet,
              shaftWaypoint ?? intent.target.position,
              state.diagnostics,
              intent.arrival.allowFrontier === true,
              intent.editAuthorization !== null,
              {
                readBlocks: body.readBlocks,
                ...(shaftWaypoint === undefined ? {} : { finalTarget: intent.target.position }),
              }
            )
          : exploreSearchTransitions(
              search,
              intent,
              feet,
              state.diagnostics,
              body.readBlocks
            );
        ({ search, transitions: executableTransitions } = supportedLandPrefix(search, executableTransitions));
        state.lastSearch = search;
        searchReturnedPrefix = search.status !== "FOUND";
        // Before blindly marching down an unverified partial prefix that still
        // leaves >MAX_NO_PATH_PREFIX_REMAINING_DISTANCE to the final target
        // (e.g., walking 80 steps into a dead-end branch while detour/escape
        // sections off the straight line were still cold), check whether a
        // complete measured corridor exists and pre-warm its sections. This
        // also runs under `allowFrontier: true` so a known shaft/corridor beats
        // wandering into a dead-end frontier prefix.
        if (
          intent.kind === "travel" &&
          shaftWaypoint === undefined &&
          !state.relayAttempted &&
          !state.prefixCorridorPrewarmChecked &&
          state.shaftWaypoints === null &&
          executableTransitions.length > 0 &&
          (search.status === "INSUFFICIENT_EVIDENCE" ||
            search.status === "NO_PATH_IN_MEMORY" ||
            search.status === "BUDGET_EXHAUSTED") &&
          search.prefix !== null &&
          prefixRemainingDistance(search.prefix, searchTarget) > MAX_NO_PATH_PREFIX_REMAINING_DISTANCE &&
          exhaustedSearchField(state.limits, state.used) === null &&
          scheduleRemaining(state) > 0
        ) {
          state.prefixCorridorPrewarmChecked = true;
          const corridorPlan = await prepareAndResolveCorridorRelayPlan(
            state,
            feet,
            intent.target.position,
            false,
            signal
          );
          if (corridorPlan !== null || intent.arrival.allowFrontier !== true) {
            state.relayAttempted = true;
          }
          if (corridorPlan !== null) {
            let unlockedFound: MinecraftRouteSearchResult | null = null;
            if (
              (search.status === "INSUFFICIENT_EVIDENCE" || search.unavailableSections.length > 0) &&
              exhaustedSearchField(state.limits, state.used) === null &&
              scheduleRemaining(state) > 0
            ) {
              const recheck = await searchRoute(
                state,
                intent,
                searchTarget,
                searchArrival,
                goalMetric,
                exploreCorridor,
                signal,
                {
                  ...(maxYCap === undefined ? {} : { maxYCap }),
                  useLocalBox: false,
                }
              );
              assertDispatchAllowed(state, signal);
              if (recheck.status === "CANCELLED") {
                throw new NavigationStop("cancelled", "cancelled");
              }
              if (recheck.status === "FOUND" && recheck.transitions.length > 0) {
                unlockedFound = recheck;
              }
            }
            if (unlockedFound !== null) {
              search = unlockedFound;
              state.lastSearch = unlockedFound;
              executableTransitions = unlockedFound.transitions;
              searchReturnedPrefix = false;
              state.lastStopDetail = null;
              state.diagnostics.push(
                `pre-warming measured corridor unlocked direct FOUND route (${unlockedFound.transitions.length} steps) instead of unverified partial prefix`
              );
            } else {
              applyCorridorRelayPlan(state, corridorPlan);
              state.lastSearch = null;
              state.lastStopDetail = null;
              state.diagnostics.push(
                `preferred measured corridor over unverified ${search.status} partial prefix (corridor relay plan: ${corridorPlan.waypoints.length} waypoint(s) over ${corridorPlan.totalHops} hop(s))`
              );
              continue;
            }
          }
        }
        if (executableTransitions.length === 0) {
          state.lastStopDetail = searchStopDetail(search, feet);
          if (intent.kind === "explore") {
            if (search.status === "BUDGET_EXHAUSTED") {
              const frontierFailure = await handleExploreNoPath(
                state,
                intent,
                search.status,
                signal
              );
              if (frontierFailure === null) {
                state.lastStopDetail = null;
                state.lastEditDiagnostic = null;
                continue;
              }
              if (
                exhaustedSearchField(state.limits, state.used) === null &&
                scheduleRemaining(state) > 0 &&
                (await tryAuthorizedLocalEdit(
                  state,
                  intent,
                  search,
                  feet,
                  measured.snapshot,
                  signal
                ))
              ) {
                state.lastStopDetail = null;
                continue;
              }
              if (state.lastEditDiagnostic?.startsWith("solid_terrain_ahead:")) {
                throw new NavigationStop("blocked", "solid_terrain_ahead");
              }
              if (state.lastEditDiagnostic?.startsWith("open_water_ahead:")) {
                throw new NavigationStop("blocked", "open_water_ahead");
              }
              throw new NavigationStop(
                "budget",
                searchBudgetStopReason(search, state)
              );
            }
            // The search already identified the edge that lacks evidence.
            // Read that edge before declaring an unknown boundary; a second
            // search can then use the same map the body just measured.
            if (await observeSearchBoundary(state, intent, search, signal)) {
              state.lastStopDetail = null;
              continue;
            }
            if (
              await tryCenterInCurrentCell(
                state,
                intent,
                search,
                feet,
                signal
              )
            ) {
              state.lastStopDetail = null;
              continue;
            }
            if (search.status === "UNSUPPORTED") {
              if (
                intent.editAuthorization !== null &&
                (await tryAuthorizedLocalEdit(
                  state,
                  intent,
                  search,
                  feet,
                  measured.snapshot,
                  signal
                ))
              ) {
                state.lastStopDetail = null;
                continue;
              }
              if (state.lastStopDetail !== null) {
                state.diagnostics.push(
                  `explore blocked by unsupported movement: ${state.lastStopDetail}`
                );
              }
              throw new NavigationStop("blocked", "unsupported_route");
            }
            if (search.status === "NO_PATH_IN_MEMORY" && search.reason === "descent_limit") {
              const descentNote = `descent cap maxDescent=${intent.maxDescent} reached ${EXPLORE_DESCENT_HINT}`;
              state.lastStopDetail =
                state.lastStopDetail !== null && state.lastStopDetail.length > 0
                  ? truncateDetail(`${descentNote}; ${state.lastStopDetail}`)
                  : descentNote;
              throw new NavigationStop("blocked", "descent_limit");
            }
            if (search.status === "NO_PATH_IN_MEMORY" && search.reason === "ascent_limit") {
              const ascentNote = `ascent cap maxAscent=${intent.maxAscent} reached (omit maxAscent or pass higher maxAscent in a new delegation)`;
              state.lastStopDetail =
                state.lastStopDetail !== null && state.lastStopDetail.length > 0
                  ? truncateDetail(`${ascentNote}; ${state.lastStopDetail}`)
                  : ascentNote;
              throw new NavigationStop("blocked", "ascent_limit");
            }
            if (search.status === "FOUND") {
              if (usedPendingFrontier) {
                state.lastStopDetail = null;
                continue;
              }
              const projection = project(intent.origin, intent.bearing, feet);
              if (
                projection.along >= intent.distance - EXPLORE_DISTANCE_TOLERANCE &&
                measured.measure.onGround !== true
              ) {
                state.lastStopDetail =
                  "target distance reached while not grounded; grounded stance is required to confirm explore arrival";
                throw new NavigationStop("blocked", "not_grounded");
              }
              state.lastStopDetail = truncateDetail(
                `search returned FOUND with 0 transitions at (${round2(feet.x)},${round2(feet.y)},${round2(feet.z)}) ` +
                  `along=${round2(projection.along)}/${round2(intent.distance)} target=(${round2(searchTarget.x)},${round2(searchTarget.y)},${round2(searchTarget.z)})`
              );
              throw new NavigationStop("blocked", "unexpected_found");
            }
            // Probe open lateral frontiers before spending local edits or declaring solid_terrain_ahead,
            // matching the BUDGET_EXHAUSTED branch so corridors beside solid walls are reused first.
            const failure = await handleExploreNoPath(state, intent, search.status, signal);
            if (failure === null) {
              state.lastStopDetail = null;
              state.lastEditDiagnostic = null;
              continue;
            }
            if (
              intent.editAuthorization !== null &&
              (search.status === "NO_PATH_IN_MEMORY" ||
                search.status === "INSUFFICIENT_EVIDENCE") &&
              (await tryAuthorizedLocalEdit(
                state,
                intent,
                search,
                feet,
                measured.snapshot,
                signal
              ))
            ) {
              state.lastStopDetail = null;
              continue;
            }
            {
              const rejected = search.elevationRejected;
              if (rejected !== undefined) {
                const notes: string[] = [];
                if (rejected.descent && intent.maxDescent !== null) {
                  notes.push(`downward routes exceeded maxDescent=${intent.maxDescent} ${EXPLORE_DESCENT_HINT}`);
                }
                if (rejected.ascent && intent.maxAscent !== null) {
                  notes.push(`upward routes exceeded maxAscent=${intent.maxAscent} (omit maxAscent or pass higher maxAscent in a new delegation)`);
                }
                if (notes.length > 0) {
                  const elevationNote = notes.join("; ");
                  state.diagnostics.push(elevationNote);
                  state.lastStopDetail = truncateDetail(
                    state.lastStopDetail
                      ? `${elevationNote}; ${state.lastStopDetail}`
                      : elevationNote
                  );
                }
              }
              if (
                (search.status === "NO_PATH_IN_MEMORY" ||
                  search.status === "INSUFFICIENT_EVIDENCE") &&
                state.lastEditDiagnostic?.startsWith("solid_terrain_ahead:")
              ) {
                throw new NavigationStop("blocked", "solid_terrain_ahead");
              }
              if (
                (search.status === "NO_PATH_IN_MEMORY" ||
                  search.status === "INSUFFICIENT_EVIDENCE") &&
                state.lastEditDiagnostic?.startsWith("open_water_ahead:")
              ) {
                throw new NavigationStop("blocked", "open_water_ahead");
              }
              throw new NavigationStop(failure.status, failure.reason);
            }
          }
          if (shaftWaypoint === undefined && (targetBlocker != null || exactFeet) &&
              (search.status === "BUDGET_EXHAUSTED" || search.status === "NO_PATH_IN_MEMORY" ||
                (targetBlocker != null && search.status === "INSUFFICIENT_EVIDENCE"))) {
            checkStalledTravelTarget(state, intent, feet, false, targetBlocker);
          }
          if (
            search.status === "INSUFFICIENT_EVIDENCE" &&
            (await observeSearchBoundary(state, intent, search, signal))
          ) {
            state.lastStopDetail = null;
            continue;
          }
          if (
            (search.status === "NO_PATH_IN_MEMORY" ||
              search.status === "INSUFFICIENT_EVIDENCE" ||
              search.status === "BUDGET_EXHAUSTED") &&
            (await tryCenterInCurrentCell(
              state,
              intent,
              search,
              feet,
              signal
            ))
          ) {
            state.lastStopDetail = null;
            continue;
          }
          if (shaftWaypoint !== undefined) {
            const { x, y, z } = shaftWaypoint;
            // A measured corridor relay can be unreachable only because one
            // locally diggable block sits on the waypoint approach. When the
            // caller authorized edits, aim the bounded local edit at the relay
            // itself instead of the far final destination; a cleared relay
            // keeps the corridor plan alive rather than discarding it.
            if (
              (state.relaySource === "corridor" || state.relaySource === "shaft") &&
              intent.editAuthorization !== null &&
              (search.status === "NO_PATH_IN_MEMORY" ||
                search.status === "INSUFFICIENT_EVIDENCE" ||
                (search.status === "BUDGET_EXHAUSTED" &&
                  distance3d(feet, shaftWaypoint) <= MAX_BUDGET_EXHAUSTED_EDIT_DISTANCE) ||
                search.status === "UNSUPPORTED")
            ) {
              if (await tryAuthorizedLocalEdit(
                state,
                intent,
                search,
                feet,
                measured.snapshot,
                signal,
                shaftWaypoint
              )) {
                unreachableShaftWaypoints = 0;
                state.lastStopDetail = null;
                state.preservedRelayToolRefusal = null;
                continue;
              }
              const relayEditDiagnostic = state.lastEditDiagnostic;
              const relayBlockedByToolOmission = isCallerToolRefusalDiagnostic(relayEditDiagnostic);
              if (relayBlockedByToolOmission && relayEditDiagnostic !== null) {
                state.preservedRelayToolRefusal ??= relayEditDiagnostic;
              }
              // A refused or inapplicable edit must not leak its diagnostic
              // into the later stop reason for a different destination.
              state.lastEditDiagnostic = null;
              if (
                state.relaySource === "corridor" &&
                !relayBlockedByToolOmission &&
                !hasLocalFailedTransition(state, feet)
              ) {
                reportCorridorBlockedSegment(state, shaftWaypoint, search);
              }
            } else if (
              state.relaySource === "corridor" &&
              !hasLocalFailedTransition(state, feet)
            ) {
              reportCorridorBlockedSegment(state, shaftWaypoint, search);
            }
            const relayLabel = state.relaySource === "corridor"
              ? "corridor relay"
              : "shaft waypoint";
            state.diagnostics.push(
              `skipped unreachable ${relayLabel} (${round2(x)},${round2(y)},${round2(z)}): ${search.status}`
            );
            unreachableShaftWaypoints += 1;
            if (
              unreachableShaftWaypoints >= 2 &&
              state.relaySource === "corridor" &&
              state.corridorBlockedReplans < MAX_CORRIDOR_BLOCKED_REPLANS &&
              exhaustedSearchField(state.limits, state.used) === null &&
              scheduleRemaining(state) > 0
            ) {
              state.corridorBlockedReplans += 1;
              const previousBucketKeys = state.relayBucketKeys;
              const alternatePlan = await prepareAndResolveCorridorRelayPlan(
                state,
                feet,
                intent.target.position,
                intent.arrival.allowFrontier === true,
                signal
              );
              const repeatsTail =
                alternatePlan !== null &&
                previousBucketKeys !== null &&
                alternatePlan.bucketKeys.length > 0 &&
                alternatePlan.bucketKeys.length <= previousBucketKeys.length &&
                alternatePlan.bucketKeys.every(
                  (bucketKey, index) =>
                    bucketKey ===
                    previousBucketKeys[
                      previousBucketKeys.length - alternatePlan.bucketKeys.length + index
                    ]
                );
              if (alternatePlan !== null && !repeatsTail) {
                applyCorridorRelayPlan(state, alternatePlan);
                unreachableShaftWaypoints = 0;
                state.lastSearch = null;
                state.lastStopDetail = null;
                state.diagnostics.push(
                  "corridor relay replanned after unreachable relays"
                );
                continue;
              }
            }
            state.shaftWaypointIndex = unreachableShaftWaypoints >= 2
              ? state.shaftWaypoints!.length
              : state.shaftWaypointIndex + 1;
            state.lastSearch = null;
            state.lastStopDetail = null;
            continue;
          }
          if (
            delegatedFallback !== null &&
            exhaustedSearchField(state.limits, state.used) === null &&
            scheduleRemaining(state) > 0
          ) {
            // The single heuristic anchor may be unreachable while another stance
            // inside the caller's delegated near volume is reachable; search the full volume.
            const fullVolume = await searchRoute(
              state,
              intent,
              delegatedFallback.target,
              delegatedFallback.arrival,
              delegatedFallback.goalMetric,
              exploreCorridor,
              signal,
              maxYCap === undefined ? undefined : { maxYCap }
            );
            assertDispatchAllowed(state, signal);
            if (fullVolume.status === "CANCELLED") {
              throw new NavigationStop("cancelled", "cancelled");
            }
            const { search: supportedFullVolume, transitions: fullTransitions } = supportedLandPrefix(
              fullVolume,
              travelSearchTransitions(
                fullVolume,
                feet,
                intent.target.position,
                state.diagnostics,
                intent.arrival.allowFrontier === true,
                intent.editAuthorization !== null,
                { readBlocks: body.readBlocks }
              )
            );
            if (fullTransitions.length > 0) {
              search = fullVolume;
              state.lastSearch = fullVolume;
              executableTransitions = fullTransitions;
              searchReturnedPrefix = fullVolume.status !== "FOUND";
              state.lastStopDetail = null;
            } else if (fullVolume.status !== "INVALIDATED") {
              search = supportedFullVolume;
              state.lastSearch = supportedFullVolume;
              state.lastStopDetail = searchStopDetail(supportedFullVolume, feet);
            }
          }
          if (
            executableTransitions.length === 0 &&
            (search.status === "NO_PATH_IN_MEMORY" ||
              search.status === "BUDGET_EXHAUSTED") &&
            !state.anchoredNearTargetTried &&
            !state.nearAnchorChecked &&
            intent.arrival.kind === "near" &&
            exhaustedSearchField(state.limits, state.used) === null
          ) {
            state.nearAnchorChecked = true;
            const radius = Math.min(0.75, intent.arrival.radius);
            const resolved = resolveStandableNearTarget(intent, feet, false);
            if (resolved !== null && !("blocker" in resolved)) {
              state.anchoredNearTargetTried = true;
              const standable = "resolved" in resolved ? resolved.resolved : resolved.anchor;
              if ("resolved" in resolved) {
                state.standingTarget = standable;
                intent = withStandingTarget(intent, standable);
                if (arrivalSatisfied(intent, measured.measure)) continue;
              }
              const anchoredSearch = await searchRoute(
                state,
                intent,
                standable,
                {
                  kind: "near",
                  radius,
                  coordinates: "cell",
                },
                "3d",
                exploreCorridor,
                signal
              );
              assertDispatchAllowed(state, signal);
              const { transitions: anchoredTransitions } = supportedLandPrefix(
                anchoredSearch,
                travelSearchTransitions(
                  anchoredSearch,
                  feet,
                  intent.target.position,
                  state.diagnostics,
                  intent.arrival.allowFrontier === true,
                  intent.editAuthorization !== null,
                  { readBlocks: body.readBlocks }
                )
              );
              if (anchoredTransitions.length > 0) {
                search = anchoredSearch;
                state.lastSearch = anchoredSearch;
                executableTransitions = anchoredTransitions;
                searchReturnedPrefix = anchoredSearch.status !== "FOUND";
                state.lastStopDetail = null;
                state.diagnostics.push(
                  `anchored near target to standable (${Math.floor(standable.x)},${Math.floor(standable.y)},${Math.floor(standable.z)})`
                );
              }
            }
          }
          // Reactive corridor fallback: a short/medium voxel search that fails
          // on a wall or an exhausted budget retries once through measured
          // corridor relays before any authorized digging is considered.
          if (
            executableTransitions.length === 0 &&
            intent.kind === "travel" &&
            !state.relayAttempted &&
            state.shaftWaypoints === null &&
            (search.status === "BUDGET_EXHAUSTED" ||
              search.status === "NO_PATH_IN_MEMORY" ||
              search.status === "INSUFFICIENT_EVIDENCE") &&
            exhaustedSearchField(state.limits, state.used) === null &&
            scheduleRemaining(state) > 0
          ) {
            state.relayAttempted = true;
            let corridorPlan = await prepareAndResolveCorridorRelayPlan(
              state,
              feet,
              intent.target.position,
              intent.arrival.allowFrontier === true,
              signal
            );
            if (
              corridorPlan === null &&
              typeof spatial.queryNearestCorridor === "function" &&
              distance3d(feet, intent.target.position) > 8 &&
              exhaustedSearchField(state.limits, state.used) === null &&
              scheduleRemaining(state) > 0
            ) {
              const nearest = spatial.queryNearestCorridor({
                dim: corridorRelayDimension(state),
                target: feet,
                maxRadius: 8,
              });
              if (nearest !== null && distance3d(feet, nearest.nearestPoint) > 2) {
                const entry = nearest.nearestPoint;
                const entryPlan = await prepareAndResolveCorridorRelayPlan(
                  state,
                  entry,
                  intent.target.position,
                  intent.arrival.allowFrontier === true,
                  signal
                );
                if (entryPlan !== null) {
                  const firstWp = entryPlan.waypoints[0];
                  const waypoints =
                    firstWp !== undefined && distance3d(entry, firstWp) <= 1.5
                      ? entryPlan.waypoints
                      : [entry, ...entryPlan.waypoints];
                  corridorPlan = { ...entryPlan, waypoints };
                }
              }
            }
            if (corridorPlan !== null) {
              applyCorridorRelayPlan(state, corridorPlan);
              state.lastSearch = null;
              state.lastStopDetail = null;
              state.diagnostics.push(
                `corridor relay fallback after ${search.status} (corridor relay plan: ${corridorPlan.waypoints.length} waypoint(s) over ${corridorPlan.totalHops} hop(s))`
              );
              continue;
            }
          }
          const editStatusEligible =
            search.status === "NO_PATH_IN_MEMORY" ||
            search.status === "INSUFFICIENT_EVIDENCE" ||
            (search.status === "BUDGET_EXHAUSTED" &&
              distance3d(feet, searchTarget) <= MAX_BUDGET_EXHAUSTED_EDIT_DISTANCE) ||
            search.status === "UNSUPPORTED";
          if (
            executableTransitions.length === 0 &&
            intent.kind === "travel" &&
            intent.editAuthorization !== null &&
            editStatusEligible
          ) {
            const adjacentBridge = findAdjacentCorridorBridge(
              state,
              feet,
              intent.target.position,
              intent.arrival.allowFrontier === true
            );
            if (adjacentBridge !== null) {
              state.triedEditKeys.add(adjacentBridge.key);
              if (
                await tryAuthorizedLocalEdit(
                  state,
                  intent,
                  search,
                  feet,
                  measured.snapshot,
                  signal,
                  adjacentBridge.entry
                )
              ) {
                applyCorridorRelayPlan(state, adjacentBridge.plan);
                state.lastSearch = null;
                state.lastStopDetail = null;
                state.diagnostics.push(
                  `adjacent corridor bridge toward ${formatCell(adjacentBridge.entry)} (${adjacentBridge.plan.totalHops} hop(s) to target)`
                );
                continue;
              }
              state.lastEditDiagnostic = null;
            }
          }
          if (
            executableTransitions.length === 0 &&
            intent.editAuthorization !== null &&
            editStatusEligible &&
            (await tryAuthorizedLocalEdit(
              state,
              intent,
              search,
              feet,
              measured.snapshot,
              signal
            ))
          ) {
            state.lastStopDetail = null;
            continue;
          }
          if (
            executableTransitions.length === 0 &&
            maxYCap !== undefined &&
            exhaustedSearchField(state.limits, state.used) === null &&
            scheduleRemaining(state) > 0
          ) {
            // A nearby goal can still require an uphill detour when live edits are inapplicable.
            const fallback = await searchRoute(
              state, intent, searchTarget, searchArrival, goalMetric, exploreCorridor, signal
            );
            assertDispatchAllowed(state, signal);
            if (fallback.status === "CANCELLED") {
              throw new NavigationStop("cancelled", "cancelled");
            }
            const { search: supportedFallback, transitions: fallbackTransitions } = supportedLandPrefix(
              fallback,
              travelSearchTransitions(
                fallback,
                feet,
                intent.target.position,
                state.diagnostics,
                intent.kind === "travel" && intent.arrival.allowFrontier === true,
                intent.editAuthorization !== null,
                { readBlocks: body.readBlocks }
              )
            );
            if (fallbackTransitions.length > 0) {
              search = fallback;
              state.lastSearch = fallback;
              executableTransitions = fallbackTransitions;
              searchReturnedPrefix = fallback.status !== "FOUND";
              state.lastStopDetail = null;
            } else if (fallback.status !== "INVALIDATED") {
              search = supportedFallback;
              state.lastSearch = supportedFallback;
              state.lastStopDetail = searchStopDetail(supportedFallback, feet);
            }
          }
          if (executableTransitions.length === 0) {
            if (
              intent.kind === "travel" &&
              state.preservedRelayToolRefusal !== null &&
              !isSpecificEditRefusalDiagnostic(state.lastEditDiagnostic)
            ) {
              state.lastEditDiagnostic = state.preservedRelayToolRefusal;
            }
            if (
              intent.kind === "travel" &&
              state.lastEditDiagnostic?.startsWith("solid_terrain_ahead:")
            ) {
              throw new NavigationStop("NO_PATH", "solid_terrain_ahead");
            }
            if (
              intent.kind === "travel" &&
              state.lastEditDiagnostic?.startsWith("open_water_ahead:")
            ) {
              throw new NavigationStop("NO_PATH", "open_water_ahead");
            }
            const failure = stopFromSearch(search, state);
            if (
              (failure.status === "NO_PATH" ||
                failure.status === "BUDGET_EXHAUSTED" ||
                failure.status === "BLOCKED") &&
              intent.kind === "travel"
            ) {
              const budgetExhausted = failure.status === "BUDGET_EXHAUSTED";
              const targetDiag = checkStalledTravelTarget(state, intent, feet, budgetExhausted, targetBlocker);
              if (budgetExhausted) {
                state.lastStopDetail = travelSearchBudgetDetail(
                  failure.reason, search, feet, intent.target.position, targetDiag, state.diagnostics
                );
              } else if (targetDiag !== null && !state.lastStopDetail?.includes(targetDiag)) {
                const diagParts = [targetDiag];
                if (state.lastStopDetail?.startsWith("BLOCKED:") && failure.status === "NO_PATH") {
                  diagParts.unshift(state.lastStopDetail);
                } else if (
                  failure.status === "BLOCKED" &&
                  state.lastStopDetail !== null &&
                  state.lastStopDetail.length > 0
                ) {
                  diagParts.push(state.lastStopDetail);
                }
                state.lastStopDetail = truncateDetail(diagParts.join("; "));
              }
            } else if (failure.status === "INSUFFICIENT_EVIDENCE" && intent.kind === "travel") {
              if (
                intent.arrival.allowFrontier !== true &&
                state.used.surfaceReads < state.limits.maxSurfaceReads
              ) {
                const geometric = shortRangeGeometricBlockage(state, search, feet, intent.target.position);
                if (geometric !== null) {
                  state.lastStopDetail = state.lastStopDetail !== null && state.lastStopDetail.length > 0
                    ? truncateDetail(`${geometric}; ${state.lastStopDetail}`)
                    : geometric;
                  throw new NavigationStop("NO_PATH", "no_path_geometry");
                }
              }
              const portalNote = portalTargetOpeningNote(intent);
              if (portalNote !== null && !state.lastStopDetail?.includes(portalNote)) {
                state.lastStopDetail = truncateDetail(
                  state.lastStopDetail ? `${state.lastStopDetail}; ${portalNote}` : portalNote
                );
              }
            }
            if (intent.kind === "travel" && intent.arrival.allowFrontier === true &&
                !state.displacementUnknown && search.status !== "INVALIDATED" &&
                state.segments.length > 0 &&
                (failure.status === "NO_PATH" ||
                  failure.status === "BUDGET_EXHAUSTED" ||
                  failure.status === "BLOCKED" ||
                  failure.status === "INSUFFICIENT_EVIDENCE")) {
              assertDispatchAllowed(state, signal);
              state.lastStopDetail ??= targetBlocker ?? null;
              throw new NavigationStop("arrived", "frontier_arrived");
            }
            if (targetBlocker != null && intent.kind === "travel" && intent.arrival.allowFrontier !== true &&
                search.status !== "CANCELLED" && search.status !== "INVALIDATED" &&
                failure.status !== "BUDGET_EXHAUSTED") {
              state.lastStopDetail = targetBlocker;
              throw new NavigationStop("NO_PATH", "no_path_geometry");
            }
            throw new NavigationStop(failure.status, failure.reason);
          }
        }
        if (shaftWaypoint !== undefined) unreachableShaftWaypoints = 0;
        state.lastEditDiagnostic = null;
        state.preservedRelayToolRefusal = null;
        state.route = { transitions: executableTransitions, nextIndex: 0 };
        state.routeIsComplete = !searchReturnedPrefix;
        state.prefixTransitions = executableTransitions;
      }

      const remainingDistance = Math.max(
        0,
        state.limits.maxDistance - state.used.distance
      );
      let preVerified: TransitionCheck | null = null;
      const retainedRoute = state.route;
      if (retainedRoute !== null) {
        const synthesized = await synthesizeDiagonalPrefix(
          state,
          retainedRoute,
          feet,
          executableTransitions,
          exploreCorridor,
          remainingDistance,
          signal
        );
        if (synthesized !== null) {
          state.route = synthesized.route;
          state.prefixTransitions = synthesized.route.transitions;
          executableTransitions = synthesized.transitions;
          preVerified = synthesized.check;
        }
      }
      const firstTransition = executableTransitions[0]!;
      if (!intent.allowedModes.includes(firstTransition.kind)) {
        state.lastStopDetail = `route candidate requires ${firstTransition.kind}, which is not in allowedModes (${intent.allowedModes.join("/")})`;
        throw new NavigationStop("blocked", `disallowed_mode:${firstTransition.kind}`);
      }
      const firstLength =
        firstTransition.kind === "ladder"
          ? distance3d(firstTransition.from, firstTransition.to)
          : horizontalDistance(firstTransition.from, firstTransition.to);
      if (remainingDistance + 1e-9 < firstLength) {
        throw new NavigationStop("budget", "maxDistance");
      }
      const maxSegmentDistance = Math.min(
        MAX_SEGMENT_DISTANCE,
        remainingDistance
      );
      const firstCanChainWalk =
        firstTransition.kind === "walk" ||
        (continuousElevation &&
          (firstTransition.kind === "step" ||
            (firstTransition.kind === "drop" &&
              Math.abs(firstTransition.to.y - firstTransition.from.y) <= MAX_WALK_STEP_HEIGHT)));
      const allowElevationWindow =
        continuousElevation &&
        (intent.allowedModes.includes("step") ||
          intent.allowedModes.includes("drop"));
      const windowPlan = firstCanChainWalk
        ? planWalkWindow(
            { transitions: executableTransitions },
            feet,
            maxSegmentDistance,
            MAX_WALK_WINDOW_CELLS,
            {
              allowElevationSteps: allowElevationWindow,
              allowDropSteps: intent.allowedModes.includes("drop"),
            }
          )
        : null;
      const singleSegmentPlan = planSegment(
        { transitions: executableTransitions },
        feet,
        maxSegmentDistance
      );
      const plan =
        windowPlan !== null &&
        (windowPlan.cells >= 2 ||
          !Number.isInteger(firstTransition.to.y - firstTransition.from.y) ||
          windowPlan.hasStepDown === true ||
          singleSegmentPlan === null)
          ? windowPlan
          : singleSegmentPlan;
      if (plan === null) {
        const unsupported = segmentUnsupportedReason(firstTransition);
        if (unsupported !== null) {
          if (unsupported === "ladder_geometry") {
            state.lastStopDetail =
              "route contains a climb transition outside supported ladder/vine/scaffolding geometry";
          }
          throw new NavigationStop("blocked", `unsupported_segment:${unsupported}`);
        }
        discardRoute(state);
        if (!chargedStaleRetry) charge(state, { replans: 1 });
        if (state.used.replans >= state.limits.maxReplans) {
          throw new NavigationStop("budget", "maxReplans");
        }
        continue;
      }
      if (intent.kind === "explore") {
        const violation = explorePlanViolation(intent, plan);
        if (violation !== null) {
          throw new NavigationStop("stopped", violation);
        }
      }
      const verification = await verifyPlan(
        state,
        plan,
        feet,
        signal,
        preVerified
      );
      if (!verification.ok) {
        state.lastStopDetail = truncateDetail(verification.detail);
        state.diagnostics.push(`route invalidated: ${verification.detail}`);
        let repeatedInvalidTransition = false;
        if (
          (verification.failedStatus === "BLOCKED" ||
            verification.failedStatus === "UNSUPPORTED") &&
          verification.failedCheck !== undefined
        ) {
          const check = verification.failedCheck;
          const fromCell = check.plannedFrom ?? check.from;
          const toCell = check.to;
          const kind = check.kind;
          const plannedStart =
            check.plannedFrom ??
            (plan.transitions[0] !== undefined &&
            stanceCellKey(check.from) === stanceCellKey(plan.transitions[0].from)
              ? plan.transitions[0].from
              : vec(Math.floor(check.from.x) + 0.5, check.from.y, Math.floor(check.from.z) + 0.5));
          const offCenterDeparture =
            horizontalDistance(check.from, plannedStart) > MIN_SUBCELL_CENTERING_STEP;
          let canonicalEdgeOpen = false;
          if (
            offCenterDeparture &&
            state.used.verifications < state.limits.maxVerifications &&
            !hasExhaustedCellCentering(state, stanceCellKey(check.from))
          ) {
            const canonicalVerdict = await verifyLiveTransition(
              state,
              { kind, from: plannedStart, to: toCell },
              signal,
              false
            );
            canonicalEdgeOpen = canonicalVerdict.status === "OPEN";
          }
          if (canonicalEdgeOpen) {
            state.diagnostics.push(
              `off-center departure invalidated ${kind} while canonical edge ${stanceCellKey(plannedStart)}->${stanceCellKey(toCell)} remains OPEN; replanning with calibration`
            );
          } else {
            const failedKey = `${stanceCellKey(fromCell)}->${stanceCellKey(toCell)}|${kind}`;
            repeatedInvalidTransition = state.failedTransitions.has(failedKey);
            state.failedTransitions.set(failedKey, { fromCell, toCell, kind });
            if (state.failedTransitions.size > MAX_FAILED_TRANSITIONS) {
              state.failedTransitions.delete(state.failedTransitions.keys().next().value!);
            }
          }
        }
        discardRoute(state);
        if (repeatedInvalidTransition) {
          throw new NavigationStop(
            "blocked",
            verification.failedStatus === "UNSUPPORTED"
              ? "unsupported_route"
              : "no_path_geometry"
          );
        }
        if (!chargedStaleRetry) charge(state, { replans: 1 });
        if (state.used.replans >= state.limits.maxReplans) {
          throw new NavigationStop("budget", "maxReplans");
        }
        state.lastMeasure = measured.measure;
        continue;
      }
      state.lastStopDetail = null;
      if (searchReturnedPrefix && !chargedStaleRetry) {
        charge(state, { replans: 1 });
      }
      const remainingToGoal = (pose: MinecraftNavigationVec3) =>
        intent.kind === "travel"
          ? travelRemaining(intent, pose)
          : Math.max(0, intent.distance - project(intent.origin, intent.bearing, pose).along);
      state.bestGoalProgress ??= remainingToGoal(feet);
      const execution = await executePlan(
        state,
        plan,
        feet,
        signal,
        intent
      );
      if (execution === null) continue;
      const measuredFeet = execution.measure?.feet ?? null;
      const currentRemaining = measuredFeet === null ? null : remainingToGoal(measuredFeet);
      const madeGoalProgress =
        currentRemaining !== null && currentRemaining <= state.bestGoalProgress - 1;
      const cleanSegmentProgress =
        execution.stopReason === null &&
        ((execution.progress?.reached ?? 0) > 0 || (execution.receipt.movedHorizontal ?? 0) >= 0.5);
      if (madeGoalProgress) {
        state.bestGoalProgress = currentRemaining;
        state.segmentsSinceProgress = 0;
        state.executionReplans = 0;
      }
      const checkStallAndOscillation = (
        pose: MinecraftNavigationVec3,
        remaining: number
      ): boolean => {
        const advancingCompleteRoute =
          cleanSegmentProgress &&
          state.route !== null &&
          state.routeIsComplete &&
          state.route.nextIndex < state.route.transitions.length;
        if (!madeGoalProgress && !advancingCompleteRoute) state.segmentsSinceProgress += 1;
        if (state.segmentsSinceProgress < 4 || state.trace.length < 5) {
          return false;
        }
        const regionKey = (p: MinecraftNavigationVec3) =>
          `${Math.floor(p.x / 2)},${Math.floor(p.y / 2)},${Math.floor(p.z / 2)}`;
        const currentRegion = regionKey(pose);
        const currentCell = stanceCellKey(pose);
        const recent = state.trace.slice(-OSCILLATION_TRACE_WINDOW);
        const regionEntries = recent.filter(
          (p, index) =>
            regionKey(p) === currentRegion &&
            (index === 0 || regionKey(recent[index - 1]!) !== currentRegion)
        ).length;
        const cellRevisits = recent.filter((p) => stanceCellKey(p) === currentCell).length;
        if (regionEntries < 2 && cellRevisits < 3) {
          return false;
        }
        const revisits = regionEntries >= 2 ? regionEntries : cellRevisits;
        state.lastStopDetail = truncateDetail(
          `route oscillated without net progress (revisited ${formatCell(pose)} ${revisits} times over ${state.segmentsSinceProgress} stalled segments; remaining=${round2(remaining)})`
        );
        if (
          intent.kind === "travel" &&
          state.relaySource === "corridor" &&
          state.shaftWaypoints !== null &&
          state.shaftWaypointIndex < state.shaftWaypoints.length
        ) {
          // Cool the stalled relay segment before dropping the plan so a
          // later resolution cannot pick the same trap again. Then replan
          // once; a second oscillation stops instead of looping.
          reportCorridorBlockedSegment(
            state,
            state.shaftWaypoints[state.shaftWaypointIndex]!,
            state.lastSearch
          );
          state.shaftWaypoints = null;
          state.relayBucketKeys = null;
          state.relaySource = null;
          state.shaftWaypointIndex = 0;
          if (
            !state.corridorOscillationReplanned &&
            exhaustedSearchField(state.limits, state.used) === null &&
            scheduleRemaining(state) > 0
          ) {
            state.corridorOscillationReplanned = true;
            const alternatePlan = resolveCorridorRelayPlan(
              state,
              pose,
              intent.target.position,
              intent.arrival.allowFrontier === true
            );
            if (alternatePlan !== null) {
              applyCorridorRelayPlan(state, alternatePlan);
              state.segmentsSinceProgress = 0;
              state.lastStopDetail = null;
              state.diagnostics.push(
                "corridor relay replanned after route_oscillation"
              );
              return true;
            }
          }
        }
        if (
          intent.kind === "travel" &&
          !state.relayAttempted &&
          state.shaftWaypoints === null &&
          exhaustedSearchField(state.limits, state.used) === null &&
          scheduleRemaining(state) > 0
        ) {
          state.relayAttempted = true;
          const corridorPlan = resolveCorridorRelayPlan(
            state,
            pose,
            intent.target.position,
            intent.arrival.allowFrontier === true
          );
          if (corridorPlan !== null) {
            applyCorridorRelayPlan(state, corridorPlan);
            state.lastStopDetail = null;
            state.diagnostics.push(
              "corridor relay fallback after route_oscillation"
            );
            return true;
          }
        }
        throw new NavigationStop("stopped", "route_oscillation");
      };
      const canContinueWalk =
        unresolved === null &&
        execution.stopReason === "timeout" &&
        plan.kind === "walk" &&
        execution.measure?.feet != null &&
        ((execution.receipt.movedHorizontal ?? 0) >= 1.5 ||
          (execution.progress?.reached ?? 0) >= 2 ||
          (plan.hasStepUp === true && (execution.progress?.reached ?? 0) >= 1)) &&
        scheduleRemaining(state) > 0;
      if (execution.stopReason !== null && !canContinueWalk) {
        if (execution.stopReason === "cancelled") {
          throw new NavigationStop("cancelled", "cancelled");
        }
        if (execution.stopReason === "timeout") {
          throw new NavigationStop("timeout", "action_timeout");
        }
        const canReplanCentering =
          unresolved === null &&
          !isNonRetriableSegmentStop(execution.stopReason) &&
          (isSubCellCenteringWalk(firstTransition) || isSubCellCenteringDrop(firstTransition));
        const failedStanceKey = stanceCellKey(measuredFeet ?? feet);
        const failedStanceCount = state.failedStanceCounts.get(failedStanceKey) ?? 0;
        const canReplanBlocked =
          (execution.stopReason === "deviation" ||
            execution.stopReason === "blocked") &&
          execution.measure?.onGround === true &&
          (execution.receipt.movedHorizontal ?? 0) >= 0.25;
        const canReplanStepMiss =
          (plan.kind === "step" || plan.kind === "jump") &&
          execution.stopReason === "deviation" &&
          execution.measure?.onGround === true &&
          measuredFeet !== null &&
          horizontalDistance(feet, measuredFeet) < 1.25 &&
          Math.abs(measuredFeet.y - feet.y) <= 0.5;
        const lastAction = state.actions.at(-1);
        const lastActionStopReason = lastAction?.stopReason ?? null;
        // A stationary walk window needs a measured first-checkpoint miss.
        const canReplanStationaryMiss =
          execution.failedTransitionKey !== null &&
          execution.measure?.onGround === true &&
          (execution.stopReason === "deviation" ||
            lastActionStopReason === "blocked" ||
            lastActionStopReason === "edge") &&
          (execution.progress === null || lastAction?.waypointProgress?.reached === 0);
        const canReplanOffCenterStop =
          (!canReplanBlocked || execution.failedTransitionKey !== null) &&
          plan.kind === "walk" &&
          execution.stopReason === "blocked" &&
          (lastActionStopReason === "edge" || lastActionStopReason === "blocked") &&
          execution.measure?.onGround === true &&
          measuredFeet !== null &&
          intent.allowedModes.includes("walk") &&
          isOffCellCenter(measuredFeet) &&
          !hasExhaustedCellCentering(state, failedStanceKey);
        const canReplanGrounded =
          execution.stopReason === "not_grounded" &&
          execution.measure?.onGround === true;
        if (
          (canReplanCentering ||
            canReplanStationaryMiss ||
            canReplanBlocked ||
            canReplanStepMiss ||
            canReplanOffCenterStop ||
            canReplanGrounded) &&
          state.executionReplans < MAX_EXECUTION_REPLANS &&
          failedStanceCount < MAX_EXECUTION_REPLANS &&
          state.used.replans < state.limits.maxReplans
        ) {
          state.executionReplans += 1;
          state.failedStanceCounts.set(failedStanceKey, failedStanceCount + 1);
          state.diagnostics.push(
            `${intent.kind} replanning after ${execution.stopReason} (moved=${execution.receipt.movedHorizontal})`
          );
          discardRoute(state);
          charge(state, { replans: 1 });
          state.lastMeasure = execution.measure;
          if (canReplanCentering) {
            const targetKey = stanceCellKey(firstTransition.to);
            const startKey = stanceCellKey(feet);
            recordCellCenteringAttempt(state, targetKey);
            if (startKey !== targetKey) {
              recordCellCenteringAttempt(state, startKey);
            }
            if (measuredFeet !== null && currentRemaining !== null) {
              checkStallAndOscillation(measuredFeet, currentRemaining);
            }
            continue;
          }
          if (
            (canReplanStepMiss || canReplanOffCenterStop) &&
            measuredFeet !== null &&
            intent.allowedModes.includes("walk")
          ) {
            const cellY = feetCellY(measuredFeet.y);
            for (const cand of standingFootprintCells(measuredFeet)) {
              const cellKey = `${cand.x},${cellY},${cand.z}`;
              const center = vec(cand.x + 0.5, measuredFeet.y, cand.z + 0.5);
              const offset = horizontalDistance(measuredFeet, center);
              const withinExploreCorridor =
                intent.kind !== "explore" ||
                project(intent.origin, intent.bearing, center).lateral <=
                  intent.maxLateral + 0.01;
              if (
                offset <= MIN_SUBCELL_CENTERING_STEP ||
                !withinExploreCorridor ||
                hasExhaustedCellCentering(state, cellKey) ||
                state.used.segments >= state.limits.maxSegments ||
                state.used.actions + 1 > state.limits.maxActions ||
                state.used.distance + offset > state.limits.maxDistance + 1e-9 ||
                state.used.verifications + 1 > state.limits.maxVerifications
              ) {
                continue;
              }
              const centerPlan: SegmentPlan = Object.freeze({
                kind: "walk",
                direction: null,
                cells: 1,
                delta: vec(0, 0, 0),
                expectedTo: center,
                transitions: Object.freeze([]),
                waypoints: Object.freeze([center]),
              });
              const centerCheck = await verifyPlan(
                state,
                centerPlan,
                measuredFeet,
                signal,
                null
              );
              if (!centerCheck.ok) continue;
              state.lastStopDetail = null;
              const centerExec = await executePlan(
                state,
                centerPlan,
                measuredFeet,
                signal,
                intent
              );
              if (centerExec === null) break;
              recordCellCenteringAttempt(state, cellKey);
              if (centerExec.measure !== null) {
                state.lastMeasure = centerExec.measure;
              }
              throwIfFatalCenteringStop(centerExec.stopReason);
              const centeredFeet = centerExec.measure?.feet;
              if (
                (lastActionStopReason === "edge" || lastActionStopReason === "blocked") &&
                execution.failedTransitionKey !== null &&
                centerExec.stopReason === null &&
                centeredFeet != null && centerExec.measure?.onGround === true &&
                stanceCellKey(centeredFeet) === stanceCellKey(measuredFeet) &&
                (!isOffCellCenter(centeredFeet) ||
                  (standingFootprintCells(measuredFeet).length > 1 &&
                    standingFootprintCells(centeredFeet).length === 1))
              ) {
                // The stop was measured from an off-center stance; after
                // centering cleanly in the same cell, allow the transition to
                // be retried from the centered stance.
                state.failedTransitions.delete(execution.failedTransitionKey);
              }
              break;
            }
          }
          const replanFeet = state.lastMeasure?.feet ?? measuredFeet;
          if (replanFeet !== null) {
            checkStallAndOscillation(replanFeet, remainingToGoal(replanFeet));
          }
          continue;
        }
        if (
          intent.kind === "travel" &&
          (intent.target.kind === "feet" || intent.target.kind === "cell")
        ) {
          const stopFeet = execution.measure?.feet ?? feet;
          const exactPointRequired =
            intent.arrival.kind === "exact" ||
            (intent.arrival.kind === "near" && intent.arrival.radius < FEET_CELL_ALIGNMENT_RADIUS);
          const targetDiag = diagnoseStandingTargetCell(
            intent.target.position,
            stopFeet,
            false,
            intent.target.kind
          );
          const diagApplies =
            targetDiag !== null &&
            (targetDiag.startsWith("START_HEADROOM_BLOCKED:") ||
              (exactPointRequired && distance3d(stopFeet, intent.target.position) <= 2.5));
          if (diagApplies) {
            appendStopDetail(state, targetDiag);
          }
        }
        throw new NavigationStop("blocked", execution.stopReason);
      }
      if (execution.measure !== null) {
        state.lastMeasure = execution.measure;
        if (measuredFeet !== null && currentRemaining !== null) {
          if (execution.progress !== null) {
            advanceRetainedBy(state, execution.progress.reached);
          } else {
            advanceRetainedRoute(state, feet, plan, measuredFeet);
          }
          maybeEmitNearEnd(state, intent, measuredFeet, onProgress);
          if (checkStallAndOscillation(measuredFeet, currentRemaining)) {
            continue;
          }
        }
      }
    }
  }

  /**
   * Finds BLOCKED boundaries originating from this cell while the body is
   * off-center, so `tryCenterInCurrentCell` can verify geometrically whether
   * centering to `(floor(x) + 0.5, y, floor(z) + 0.5)` clears a fractional
   * AABB overhang collision.
   */
  function overhangBlockedBoundaries(
    search: MinecraftRouteSearchResult,
    feet: MinecraftNavigationVec3
  ): readonly MinecraftRouteBoundary[] {
    const cellX = Math.floor(feet.x);
    const cellY = feetCellY(feet.y);
    const cellZ = Math.floor(feet.z);
    if (
      Math.abs(feet.x - (cellX + 0.5)) <= MIN_SUBCELL_CENTERING_STEP &&
      Math.abs(feet.z - (cellZ + 0.5)) <= MIN_SUBCELL_CENTERING_STEP
    ) {
      return [];
    }
    const matches: MinecraftRouteBoundary[] = [];
    const seen = new Set<string>();
    for (const boundary of search.boundaries) {
      if (boundary.status !== "BLOCKED") continue;
      if (
        Math.floor(boundary.from.x) !== cellX ||
        feetCellY(boundary.from.y) !== cellY ||
        Math.floor(boundary.from.z) !== cellZ
      ) {
        continue;
      }
      if (horizontalDistance(boundary.from, boundary.to) <= MIN_SUBCELL_CENTERING_STEP) {
        continue;
      }
      const key = `${Math.floor(boundary.to.x)},${boundary.to.y},${Math.floor(boundary.to.z)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push(boundary);
    }
    // Prioritize 1-block orthogonal transitions (walk / 1-block step / 1-block drop)
    // before diagonals and multi-block drops so narrow 1-wide corridors and staircases
    // are always checked ahead of solid side walls.
    const rankOf = (boundary: MinecraftRouteBoundary): number => {
      const dx = Math.abs(Math.floor(boundary.to.x) - cellX);
      const dz = Math.abs(Math.floor(boundary.to.z) - cellZ);
      const dy = Math.abs(Math.floor(boundary.to.y) - cellY);
      if (dx + dz === 1 && dy <= 1) return dy;
      if (dx + dz === 1) return 2 + dy;
      return 10 + dx + dz + dy;
    };
    matches.sort((left, right) => rankOf(left) - rankOf(right));
    return matches;
  }

  /**
   * Returns horizontal block cells overlapped by the standing 0.6m body AABB
   * around `feet`, with `(floor(x), floor(z))` first and any straddled
   * supporting-lip cells ordered by proximity to `feet`.
   */
  function standingFootprintCells(
    feet: MinecraftNavigationVec3
  ): readonly { readonly x: number; readonly z: number }[] {
    const baseX = Math.floor(feet.x);
    const baseZ = Math.floor(feet.z);
    const xs =
      feet.x - 0.3 < baseX
        ? [baseX, baseX - 1]
        : feet.x + 0.3 > baseX + 1
          ? [baseX, baseX + 1]
          : [baseX];
    const zs =
      feet.z - 0.3 < baseZ
        ? [baseZ, baseZ - 1]
        : feet.z + 0.3 > baseZ + 1
          ? [baseZ, baseZ + 1]
          : [baseZ];
    if (xs.length === 1 && zs.length === 1) {
      return [{ x: baseX, z: baseZ }];
    }
    const primary = { x: baseX, z: baseZ };
    const extras: Array<{ readonly x: number; readonly z: number }> = [];
    for (const x of xs) {
      for (const z of zs) {
        if (x === baseX && z === baseZ) continue;
        extras.push({ x, z });
      }
    }
    extras.sort(
      (a, b) =>
        Math.hypot(feet.x - (a.x + 0.5), feet.z - (a.z + 0.5)) -
        Math.hypot(feet.x - (b.x + 0.5), feet.z - (b.z + 0.5))
    );
    return [primary, ...extras];
  }

  /**
   * Centers an off-center grounded body to `(cellX + 0.5, y, cellZ + 0.5)` —
   * or onto an adjacent straddled supporting cell when `floor(feet)` overhangs
   * open air on a stair/ledge lip — only when a fractional AABB overhang
   * collision is confirmed to clear once centered. This avoids wasted moves
   * into solid walls while unblocking narrow/stepped terrain.
   */
  async function tryCenterInCurrentCell(
    state: RunState,
    intent: FrozenTravelIntent | FrozenExploreIntent,
    search: MinecraftRouteSearchResult,
    feet: MinecraftNavigationVec3,
    signal: AbortSignal
  ): Promise<boolean> {
    if (!intent.allowedModes.includes("walk")) return false;
    if (state.lastMeasure?.onGround !== true) return false;
    const baseCellX = Math.floor(feet.x);
    const cellY = feetCellY(feet.y);
    const baseCellZ = Math.floor(feet.z);
    const dim = state.scope?.dimension ?? body.readEnvironmentIdentity().dimension;

    for (const { x: cellX, z: cellZ } of standingFootprintCells(feet)) {
      const isPrimaryCell = cellX === baseCellX && cellZ === baseCellZ;
      const center = vec(cellX + 0.5, feet.y, cellZ + 0.5);
      const offCenter =
        Math.abs(feet.x - center.x) > MIN_SUBCELL_CENTERING_STEP ||
        Math.abs(feet.z - center.z) > MIN_SUBCELL_CENTERING_STEP;
      if (!offCenter) continue;
      const cellKey = `${cellX},${cellY},${cellZ}`;
      if (hasExhaustedCellCentering(state, cellKey)) continue;
      const offset = horizontalDistance(feet, center);
      if (intent.kind === "explore") {
        const projection = project(intent.origin, intent.bearing, center);
        if (projection.lateral > intent.maxLateral + 0.01) continue;
      }
      if (
        state.used.segments >= state.limits.maxSegments ||
        state.used.actions + 1 > state.limits.maxActions ||
        state.used.distance + offset > state.limits.maxDistance + 1e-9 ||
        state.used.verifications + (isPrimaryCell ? 2 : 3) > state.limits.maxVerifications
      ) {
        continue;
      }

      const centerPlan: SegmentPlan = Object.freeze({
        kind: "walk",
        direction: null,
        cells: 1,
        delta: vec(0, 0, 0),
        expectedTo: center,
        transitions: Object.freeze([]),
        waypoints: Object.freeze([center]),
      });

      // For an adjacent straddled cell (e.g. resting on the lip of stair tread
      // z=203 at feet.z=202.90 while z=202 underneath is air), verify first
      // with a single walk check that `feet -> center` itself is open and
      // supported, immediately rejecting solid side walls and pits.
      let preVerifiedWalkToCenter = false;
      if (!isPrimaryCell) {
        const walkCheck = await verifyPlan(state, centerPlan, feet, signal, null);
        if (!walkCheck.ok) {
          continue;
        }
        preVerifiedWalkToCenter = true;
      }

      const overhangCandidates = isPrimaryCell
        ? overhangBlockedBoundaries(search, feet)
        : [];
      const candidateTargets: Array<{
        readonly tx: number;
        readonly ty: number;
        readonly tz: number;
        readonly toCenter: MinecraftNavigationVec3;
        readonly kind: MinecraftNavigationMode;
        readonly confirmedBlockedFromFeet: boolean;
      }> = [];
      const seenTargets = new Set<string>();
      const addCandidate = (
        tx: number,
        ty: number,
        tz: number,
        confirmedBlockedFromFeet: boolean
      ): void => {
        const key = `${tx},${ty},${tz}`;
        if (seenTargets.has(key)) return;
        seenTargets.add(key);
        const dy = ty - feet.y;
        const kind: MinecraftNavigationMode =
          dy > 0.15 ? "step" : dy < -0.15 ? "drop" : "walk";
        if (!intent.allowedModes.includes(kind)) return;
        candidateTargets.push({
          tx,
          ty,
          tz,
          toCenter: vec(tx + 0.5, ty, tz + 0.5),
          kind,
          confirmedBlockedFromFeet,
        });
      };
      for (const candidate of overhangCandidates) {
        addCandidate(
          Math.floor(candidate.to.x),
          candidate.to.y,
          Math.floor(candidate.to.z),
          true
        );
      }
      // When NO_PATH_IN_MEMORY occurred while off-center in a narrow tunnel or
      // staircase, or when probing an adjacent straddled stair-lip cell whose
      // transitions were not expanded from `floor(feet)`, append 1-block
      // orthogonal walk/step/drop neighbours and verify below that each
      // fallback neighbour was actually BLOCKED from `feet`.
      const neighborHeights = !isPrimaryCell || search.status === "NO_PATH_IN_MEMORY" ? [cellY, cellY + 1, cellY - 1] : [];
      // The top of a chest or farmland and the floor beside it can share a block Y.
      // Verify the measured walking height independently of a rejected drop into that cell.
      if (feet.y - Math.floor(feet.y) >= 0.75 && (neighborHeights.length > 0 || overhangCandidates.length > 0)) {
        neighborHeights.unshift(feet.y);
      }
      if (neighborHeights.length > 0) {
        for (const [dx, dz] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ] as const) {
          for (const y of neighborHeights) {
            addCandidate(cellX + dx, y, cellZ + dz, false);
          }
        }
      }
      if (candidateTargets.length === 0) continue;
      const targetRank = (entry: (typeof candidateTargets)[number]): number => {
        const dx = Math.abs(entry.tx - cellX);
        const dz = Math.abs(entry.tz - cellZ);
        const dy = Math.abs(feetCellY(entry.ty) - cellY);
        const base =
          dx + dz === 1 && dy <= 1
            ? dy * 2
            : dx + dz === 1
              ? 10 + dy * 2
              : 30 + (dx + dz + dy) * 2;
        return base + (entry.confirmedBlockedFromFeet ? 0 : 1);
      };
      candidateTargets.sort((left, right) => targetRank(left) - targetRank(right));

      let clearsBlocker = false;
      for (const { toCenter, kind, confirmedBlockedFromFeet } of candidateTargets.slice(0, 16)) {
        const reserveForPlan = preVerifiedWalkToCenter ? 0 : 1;
        const neededVerifications = (confirmedBlockedFromFeet ? 1 : 2) + reserveForPlan;
        if (state.used.verifications + neededVerifications > state.limits.maxVerifications) {
          break;
        }
        const check = await spatial.verifyRouteTransition({
          dim,
          kind,
          from: center,
          to: toCenter,
          body: { feet: center, width: 0.6, height: 1.8, pose: "standing" },
          rules,
          maxPrepareSections: 0,
          signal,
          clock: now,
        });
        charge(state, { verifications: 1 });
        if (check.status !== "OPEN") continue;
        if (!confirmedBlockedFromFeet) {
          const toFromFeet = vec(
            feet.x + (toCenter.x - center.x),
            toCenter.y,
            feet.z + (toCenter.z - center.z)
          );
          const beforeCheck = await spatial.verifyRouteTransition({
            dim,
            kind,
            from: feet,
            to: toFromFeet,
            body: { feet, width: 0.6, height: 1.8, pose: "standing" },
            rules,
            maxPrepareSections: 0,
            signal,
            clock: now,
          });
          charge(state, { verifications: 1 });
          if (beforeCheck.status !== "BLOCKED") continue;
        }
        clearsBlocker = true;
        break;
      }
      if (!clearsBlocker) {
        if (isPrimaryCell) {
          if (state.used.verifications >= state.limits.maxVerifications) {
            return false;
          }
          const primaryStandable = await verifyPlan(state, centerPlan, feet, signal, null);
          if (!primaryStandable.ok) {
            continue;
          }
          // `searchLandRouteAsync` preserves `feet`'s fractional X/Z offset across
          // every step, so a wall-hugging stance (e.g. z = 180.7001) can pass step 1
          // yet collide with a perpendicular wall at an L-turn or staircase 2+ steps
          // ahead. Probe once from `center` before giving up.
          if (
            intent.kind === "travel" &&
            (search.status === "NO_PATH_IN_MEMORY" ||
              search.status === "INSUFFICIENT_EVIDENCE") &&
            exhaustedSearchField(state.limits, state.used) === null &&
            scheduleRemaining(state) > 0
          ) {
            const planned = travelSearchTarget(state, intent, center);
            const centeredSearch = await searchRoute(
              state,
              intent,
              planned.target,
              planned.arrival,
              planned.goalMetric,
              undefined,
              signal,
              {
                feetOverride: center,
                maxNodesCap: 1024,
                ignoreTravelDescentLimit: search.reason === "descent_limit",
              }
            );
            assertDispatchAllowed(state, signal);
            const prevPrefixLen = search.prefix?.transitions.length ?? 0;
            const prevBestDist =
              search.prefix !== null && !search.prefix.atStart
                ? search.prefix.distanceToTarget
                : distance3d(center, planned.target);
            const centeredImprovesPrefix =
              centeredSearch.prefix !== null &&
              !centeredSearch.prefix.atStart &&
              centeredSearch.prefix.transitions.length > prevPrefixLen &&
              centeredSearch.prefix.distanceToTarget < prevBestDist - 0.75 &&
              centeredSearch.prefix.endpoint.y >=
                Math.min(feet.y, intent.target.position.y) - 0.5;
            if (centeredSearch.status === "FOUND" || centeredImprovesPrefix) {
              preVerifiedWalkToCenter = true;
              clearsBlocker = true;
            }
          }
          if (!clearsBlocker) {
            return false;
          }
        } else {
          continue;
        }
      }
      if (!preVerifiedWalkToCenter) {
        const verification = await verifyPlan(state, centerPlan, feet, signal, null);
        if (!verification.ok) {
          state.diagnostics.push(`cell centering not open: ${verification.detail}`);
          continue;
        }
      }
      discardRoute(state);
      state.lastStopDetail = null;
      const execution = await executePlan(
        state,
        centerPlan,
        feet,
        signal,
        intent
      );
      if (execution === null) return true;
      recordCellCenteringAttempt(state, cellKey);
      if (execution.measure !== null) {
        state.lastMeasure = execution.measure;
      }
      throwIfFatalCenteringStop(execution.stopReason);
      if (execution.stopReason === null) {
        state.diagnostics.push(
          `centered in cell (${cellX},${cellY},${cellZ}) from offset ${round2(offset)}`
        );
        return true;
      }
      state.diagnostics.push(
        `cell centering stopped (${execution.stopReason}) in cell (${cellX},${cellY},${cellZ})`
      );
      return false;
    }
    return false;
  }

  /** Restricts a candidate route when live evidence rules out forward support. */
  function supportedLandPrefix(
    search: MinecraftRouteSearchResult,
    transitions: readonly MinecraftRouteTransition[]
  ) {
    if (typeof body.readBlocks !== "function") return { search, transitions };
    const halfWidth = 0.3;
    const epsilon = 1e-6;
    const minLateralOverlap = Math.min(0.2, halfWidth) - epsilon;
    for (const [index, { kind, from, to }] of transitions.entries()) {
      if (kind === "ladder") continue;
      const tx = Math.floor(to.x);
      const ty = Math.floor(to.y);
      const tz = Math.floor(to.z);
      const movedX = tx !== Math.floor(from.x);
      const movedZ = tz !== Math.floor(from.z);
      if (!movedX && !movedZ) continue;

      // As in the spatial support check, only unchanged axes can use neighboring columns.
      const cells = [];
      for (let x = Math.floor(to.x - halfWidth + epsilon); x <= Math.floor(to.x + halfWidth - epsilon); x += 1) {
        for (let z = Math.floor(to.z - halfWidth + epsilon); z <= Math.floor(to.z + halfWidth - epsilon); z += 1) {
          if ((movedX && x !== tx) || (movedZ && z !== tz)) continue;
          cells.push({ x, y: ty - 1, z }, { x, y: ty, z });
        }
      }
      const { facts } = body.readBlocks(cells);
      const missingSupport = facts.length === cells.length && facts.every(fact => {
        if (fact.status !== "observed" || fact.block === null) return false;
        if (AIR_BLOCKS.has(fact.block) || FLUID_BLOCKS.has(fact.block)) return true;
        const properties = Object.fromEntries(
          Object.entries(fact.properties ?? {}).map(([key, value]) => [key, String(value)])
        );
        const shape = minecraftCollisionShapeProvider.resolve({ name: fact.block, properties }, fact.position, {
          cell: (x, y, z) => ({ pos: { x, y, z }, kind: "unobserved" }),
        });
        if (shape.kind !== "shape") return false;
        if (properties.waterlogged === "true") return true;
        const { x, y, z } = fact.position;
        const supportsLanding = (face: (typeof shape.shape.supportFaces)[number], baseY: number) => {
          const overlapX = Math.min(to.x + halfWidth, x + face.maxX) - Math.max(to.x - halfWidth, x + face.minX);
          const overlapZ = Math.min(to.z + halfWidth, z + face.maxZ) - Math.max(to.z - halfWidth, z + face.minZ);
          return Math.abs(baseY + face.top - to.y) <= epsilon &&
            overlapX > epsilon && overlapZ > epsilon &&
            (x === tx || overlapX >= minLateralOverlap) && (z === tz || overlapZ >= minLateralOverlap);
        };
        return !shape.shape.supportFaces.some(face => supportsLanding(face, y)) &&
          !(y === ty - 1 && to.y > ty &&
            protrudingSupportFacesOf(shape.shape).some(face => supportsLanding(face, y + 1)));
      });
      if (!missingSupport) continue;
      if (index > 0) return { search, transitions: transitions.slice(0, index) };
      const boundary: MinecraftRouteBoundary = {
        from, to, status: "BLOCKED",
        reason: `missing support at (${tx},${ty - 1},${tz})`,
        evidenceCells: [{ x: tx, y: ty - 1, z: tz }],
      };
      const blocked: MinecraftRouteSearchResult = {
        ...search,
        ...(search.status === "FOUND" ? { status: "NO_PATH_IN_MEMORY", reason: "no_path" } : {}),
        boundaries: [boundary, ...search.boundaries],
        prefix: null,
        transitions: [],
      };
      return { search: blocked, transitions: [] };
    }
    return { search, transitions };
  }

  /**
   * Tries caller-authorized edits at adjacent landings when A* has no usable
   * transition. Refreshes edited cells so A* can replan to the same destination.
   * Authorized edits are execution assistance, not measured walking: their
   * temporary dig/bridge hops never enter the corridor lattice.
   */
  async function tryAuthorizedLocalEdit(
    state: RunState,
    intent: FrozenTravelIntent | FrozenExploreIntent,
    search: MinecraftRouteSearchResult,
    feet: MinecraftNavigationVec3,
    snapshot: MinecraftObservationSnapshot,
    signal: AbortSignal,
    targetOverride?: MinecraftNavigationVec3
  ): Promise<boolean> {
    const previous = state.editAssistActive;
    state.editAssistActive = true;
    try {
      return await tryAuthorizedLocalEditInner(
        state,
        intent,
        search,
        feet,
        snapshot,
        signal,
        targetOverride
      );
    } finally {
      state.editAssistActive = previous;
    }
  }

  async function tryAuthorizedLocalEditInner(
    state: RunState,
    intent: FrozenTravelIntent | FrozenExploreIntent,
    search: MinecraftRouteSearchResult,
    feet: MinecraftNavigationVec3,
    snapshot: MinecraftObservationSnapshot,
    signal: AbortSignal,
    targetOverride?: MinecraftNavigationVec3
  ): Promise<boolean> {
    const auth = intent.editAuthorization;
    const priorEditDiagnostic = state.lastEditDiagnostic;
    state.lastEditDiagnostic = null;
    if (auth === null) return false;
    if (state.lastMeasure?.onGround !== true) return false;

    const fx = Math.floor(feet.x);
    const fy = Math.floor(feet.y);
    const fz = Math.floor(feet.z);

    let activeFeet = feet;
    let activeSnapshot = snapshot;
    const fromCenter = vec(fx + 0.5, fy, fz + 0.5);
    const candidates: LocalEditCandidateDescriptor[] = [];
    const seen = new Set<string>();
    const pushCandidate = (
      boundary: MinecraftRouteBoundary,
      source: "search" | "adjacent" | "target" = "search"
    ): void => {
      const tx = Math.floor(boundary.to.x);
      const ty = Math.floor(boundary.to.y);
      const tz = Math.floor(boundary.to.z);
      const stepDx = Math.abs(tx - fx);
      const stepDz = Math.abs(tz - fz);
      const stepDy = ty - fy;
      const span = stepDx + stepDz;
      const axial = stepDx === 0 || stepDz === 0;
      const longJump = axial && span === 2;
      // Only a reported boundary may describe a multi-block drop. Synthetic
      // adjacent and target candidates never claim a safe drop.
      const safeReportedDrop =
        source === "search" &&
        stepDy < -1 &&
        stepDy >= -MAX_SAFE_DROP_EDIT_DEPTH &&
        stepDx <= 1 &&
        stepDz <= 1;
      if (span === 0 || (Math.abs(stepDy) > 1 && !safeReportedDrop)) return;
      // The backend includes the collision cell in the reason when a blocked
      // boundary has no structured evidence cells.
      const collision = /collision with .*? at \(-?\d+,\s*(-?\d+),\s*-?\d+\)/.exec(boundary.reason);
      const overhead = boundary.evidenceCells?.some(cell => cell.y >= fy + 2) || (collision && Number(collision[1]) >= fy + 2);
      const jump = auth.dig && intent.allowedModes.includes("jump") && stepDy === 0 && axial && span <= 2 &&
        (longJump || overhead || !intent.allowedModes.includes("walk"));
      if (!jump && (stepDx > 1 || stepDz > 1)) return;
      const mode = jump ? "jump" : stepDy === 0 ? "walk" : stepDy > 0 ? "step" : "drop";
      if (!intent.allowedModes.includes(mode)) return;
      const key = `${fx},${fy},${fz}->${tx},${ty},${tz}:${mode}`;
      if (seen.has(key) || state.triedEditKeys.has(key)) return;
      seen.add(key);
      candidates.push({ boundary, mode, longJump, key, source });
    };

    const travelTargetPoint =
      intent.kind === "travel"
        ? targetOverride ??
          (intent.target.kind === "cell"
            ? vec(
                Math.floor(intent.target.position.x) + 0.5,
                intent.target.position.y,
                Math.floor(intent.target.position.z) + 0.5
              )
            : intent.target.position)
        : null;
    const gate: LocalEditGate = intent.kind === "travel"
      ? {
          kind: "travel",
          feet: activeFeet,
          fromCenter,
          target: travelTargetPoint!,
        }
      : {
          kind: "explore",
          feet: activeFeet,
          fromCenter,
          origin: intent.origin,
          bearing: intent.bearing,
          maxLateral: intent.maxLateral,
          maxDescent: intent.maxDescent,
          maxAscent: intent.maxAscent,
        };
    // Landing cells decide each candidate's edit cost. Unreadable cells become
    // unobserved and score higher, so a clear observed route wins. Reads are
    // chunked because the body contract caps one call at MAX_BLOCK_READS cells.
    const observed = new Map<string, string | null>();
    const readProbeObservations = (list: readonly LocalEditCandidateDescriptor[]): void => {
      if (typeof body.readBlocks !== "function" || list.length === 0) return;
      const probeCells = new Map<string, MinecraftBlockPosition>();
      for (const candidate of list) {
        for (const cell of localEditProbeCells(activeFeet, candidate.boundary.to, candidate.mode)) {
          const cellKey = localEditCellKey(cell.position);
          if (!observed.has(cellKey)) probeCells.set(cellKey, cell.position);
        }
      }
      const cells = [...probeCells.values()];
      for (let offset = 0; offset < cells.length; offset += MAX_BLOCK_READS) {
        const facts = body.readBlocks(cells.slice(offset, offset + MAX_BLOCK_READS)).facts;
        for (const fact of facts) {
          observed.set(
            localEditCellKey(fact.position),
            fact.status === "observed" ? fact.block : null
          );
        }
      }
    };
    const rankCandidates = (list: readonly LocalEditCandidateDescriptor[]): readonly LocalEditCandidateDescriptor[] => {
      readProbeObservations(list);
      return rankLocalEditCandidates({
        gate,
        candidates: list,
        observed,
        ...(state.previousStepDy === 0 ? {} : { previousStepDy: state.previousStepDy }),
      });
    };

    for (const boundary of search.boundaries) {
      if (boundary.status !== "BLOCKED") continue;
      if (
        Math.floor(boundary.from.x) !== fx ||
        Math.floor(boundary.from.y) !== fy ||
        Math.floor(boundary.from.z) !== fz
      ) {
        continue;
      }
      pushCandidate(boundary);
    }

    // Only synthesize a step toward the target when no reported boundary
    // survives gating. The pre-refactor coordinator pushed a boundary only
    // after its inline gate accepted it, so `candidates.length === 0` meant
    // exactly "no gated survivor"; ranking the search candidates reproduces
    // that condition without changing when the fallback fires.
    if (intent.kind === "travel" && rankCandidates(candidates).length === 0) {
      const target = targetOverride ?? intent.target.position;
      const stepDx = Math.sign(Math.floor(target.x) - fx);
      const stepDy = Math.max(-1, Math.min(1, Math.floor(target.y) - fy));
      const stepDz = Math.sign(Math.floor(target.z) - fz);
      if (stepDx !== 0 || stepDz !== 0) {
        pushCandidate({
          from: fromCenter,
          to: vec(fx + stepDx + 0.5, fy + stepDy, fz + stepDz + 0.5),
          status: "BLOCKED",
          reason: "local_target_blocked",
        }, "target");
        if (stepDx !== 0 && stepDz !== 0) {
          const xStep = vec(fx + stepDx + 0.5, fy + stepDy, fz + 0.5);
          const zStep = vec(fx + 0.5, fy + stepDy, fz + stepDz + 0.5);
          const xFirst = Math.abs(target.x - activeFeet.x) >= Math.abs(target.z - activeFeet.z);
          (xFirst ? [xStep, zStep] : [zStep, xStep]).forEach((to) => {
            pushCandidate({
              from: fromCenter, to, status: "BLOCKED", reason: "local_target_blocked",
            }, "target");
          });
        }
      }
    }

    const dx = intent.kind === "travel" ? travelTargetPoint!.x - activeFeet.x : intent.bearing.x;
    const dz = intent.kind === "travel" ? travelTargetPoint!.z - activeFeet.z : intent.bearing.z;
    const dy = intent.kind === "travel" ? travelTargetPoint!.y - activeFeet.y : 0;
    const threshold = intent.kind === "travel" ? 0.25 : 0.2;
    const heights = dy > 0.75 ? [1, 0] : dy < -0.75 ? [-1, 0] : [0];
    for (const [sx, sz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const towardTarget = sx * dx + sz * dz > threshold;
      for (const sy of heights) {
        if (!towardTarget && sy !== 1) continue;
        pushCandidate({
          from: fromCenter,
          to: vec(fromCenter.x + sx, fy + sy, fromCenter.z + sz),
          status: "BLOCKED",
          reason: "blocked",
        }, "adjacent");
      }
    }
    const ranked = rankCandidates(candidates);

    let actionAttempts = 0;
    let hasActionFailure = false;
    let budgetStop: "maxActions" | "edit_budget_exhausted" | undefined;
    const passableDropColumns = new Set<string>();
    const allowStepDown = intent.allowedModes.includes("drop");
    // A rejected precheck only inspects a landing. A failed action still spends an attempt.
    // Keep the existing six adjacent prechecks. A reported long jump can
    // still cross a trench when all of those adjacent landings lack support.
    for (const { boundary, mode, key } of ranked.filter((candidate, i) => i < 6 || candidate.longJump)) {
      if (actionAttempts >= 2) break;
      const tx = Math.floor(boundary.to.x);
      const ty = Math.floor(boundary.to.y);
      const tz = Math.floor(boundary.to.z);
      state.triedEditKeys.add(key);

      let remainingActions = state.limits.maxActions - state.used.actions;
      if (remainingActions <= 0) {
        throw new NavigationStop("budget", "maxActions");
      }
      assertDispatchAllowed(state, signal);

      const remainingEditCap = auth.maxEdits - state.editsUsed;
      const ascendingTarget =
        intent.kind === "travel" && intent.target.position.y > Math.floor(feet.y) + 1;
      const descendingTarget =
        intent.kind === "travel" && travelTargetPoint!.y < Math.floor(activeFeet.y) - 0.75;
      const columnKey = `${tx},${tz}`;
      let editAuth = auth;
      if (auth.placeItem !== undefined && remainingEditCap > 0) {
        const verdict = await verifyLiveTransition(state, {
          kind: mode,
          from: mode === "walk" ? activeFeet : fromCenter,
          to: boundary.to,
        }, signal);
        assertDispatchAllowed(state, signal);
        if (mode === "drop" && ty === fy - 1 && verdict.status === "OPEN") {
          passableDropColumns.add(columnKey);
        }
        // At integer feet Y the backend checks both the floor and the feet
        // cell for a supporting face. Every gap must belong to this landing.
        let floorGap =
          Number.isInteger(boundary.to.y) &&
          verdict.status === "BLOCKED" &&
          verdict.reasons.length > 0 &&
          verdict.reasons.every(reason =>
            reason.kind === "missing_support" &&
            reason.cells.some(cell => cell.y === ty - 1) &&
            reason.cells.every(cell =>
              cell.x === tx && cell.z === tz && (cell.y === ty - 1 || cell.y === ty)
            )
          );
        const hasCollision = verdict.reasons.some(reason => reason.kind === "collision");
        if (
          !floorGap && mode === "walk" && ty === fy &&
          !hasCollision &&
          typeof body.readBlocks === "function"
        ) {
          const [floor, feetCell, head] = body.readBlocks([
            { x: tx, y: ty - 1, z: tz }, { x: tx, y: ty, z: tz }, { x: tx, y: ty + 1, z: tz },
          ]).facts;
          floorGap = floor?.status === "observed" && floor.block !== null && FLUID_BLOCKS.has(floor.block) &&
            [feetCell, head].every(fact => fact?.status === "observed" && fact.block !== null && AIR_BLOCKS.has(fact.block));
        }
        // When both dig and place are authorized, a collision in the landing
        // column (e.g. leaves or rock) short-circuits verifyLiveTransition before
        // support is checked. Preserve place authorization when the landing floor
        // itself also needs bridging (unless it is a passable descending step).
        let combinedDigAndBridge = false;
        let floorHazardReplace = false;
        if (
          !floorGap &&
          auth.dig &&
          Number.isInteger(boundary.to.y) &&
          mode === "walk" &&
          ty === fy &&
          typeof body.readBlocks === "function"
        ) {
          const floor = body.readBlocks([{ x: tx, y: ty - 1, z: tz }]).facts[0];
          if (hasCollision) {
            combinedDigAndBridge =
              floor?.status === "observed" &&
              floor.block !== null &&
              (REPLACEABLE_BLOCKS.has(floor.block) || FLUID_BLOCKS.has(floor.block)) &&
              !(descendingTarget && passableDropColumns.has(columnKey));
          }
          if (
            auth.place &&
            Math.abs(tx - fx) + Math.abs(tz - fz) === 1 &&
            floor?.status === "observed" &&
            floor.block !== null &&
            isReplaceableFloorHazardBlock(floor.block)
          ) {
            floorHazardReplace = true;
          }
        }
        if (floorGap && mode === "walk" && ty === fy && descendingTarget && passableDropColumns.has(columnKey)) {
          floorGap = false;
        }
        if (!floorGap && !combinedDigAndBridge && !floorHazardReplace && !ascendingTarget && !auth.dig) continue;
        editAuth = {
          ...auth,
          place: floorGap || combinedDigAndBridge || floorHazardReplace || (ascendingTarget && auth.place),
          dig: (!floorGap || combinedDigAndBridge || floorHazardReplace) && auth.dig,
        };
      }
      if (
        editAuth.place && remainingEditCap > 0 && mode === "walk" && ty === fy &&
        Math.abs(tx - fx) + Math.abs(tz - fz) === 1 && typeof body.readBlocks === "function"
      ) {
        const cellCenter = vec(fx + 0.5, activeFeet.y, fz + 0.5);
        const offset = horizontalDistance(activeFeet, cellCenter);
        if (
          offset > 0.25 &&
          (intent.kind !== "explore" ||
            project(intent.origin, intent.bearing, cellCenter).lateral <= intent.maxLateral + 0.05) &&
          state.used.segments < state.limits.maxSegments &&
          remainingActions >= 2 &&
          state.used.distance + offset <= state.limits.maxDistance + 1e-9 &&
          state.used.verifications < state.limits.maxVerifications
        ) {
          const floor = body.readBlocks([{ x: tx, y: ty - 1, z: tz }]).facts[0];
          const isStepDownBridge =
            floor?.status === "observed" &&
            floor.block !== null &&
            isWalkableStepDownBridgeCell({
              readBlocks: body.readBlocks.bind(body),
              feet: activeFeet,
              to: boundary.to,
              toFloorBlock: floor.block,
              ascendingTarget,
              descendingTarget,
              allowStepDown,
            });
          if (
            floor?.status === "observed" &&
            floor.block !== null &&
            (REPLACEABLE_BLOCKS.has(floor.block) || FLUID_BLOCKS.has(floor.block)) &&
            !isStepDownBridge
          ) {
            const centerPlan: SegmentPlan = Object.freeze({
              kind: "walk",
              direction: null,
              cells: 1,
              delta: vec(0, 0, 0),
              expectedTo: cellCenter,
              transitions: Object.freeze([]),
              waypoints: Object.freeze([cellCenter]),
            });
            const centerCheck = await verifyPlan(state, centerPlan, activeFeet, signal, null);
            if (centerCheck.ok) {
              const centerExec = await executePlan(state, centerPlan, activeFeet, signal, intent);
              if (centerExec === null) {
                state.triedEditKeys.delete(key);
                return true;
              }
              throwIfFatalCenteringStop(centerExec.stopReason);
              const measure = centerExec.measure;
              if (measure?.feet == null || measure.onGround !== true) {
                throw new NavigationStop("blocked", "not_grounded");
              }
              state.lastMeasure = measure;
              activeFeet = measure.feet;
              if (Math.floor(activeFeet.x) !== fx || Math.floor(activeFeet.y) !== fy || Math.floor(activeFeet.z) !== fz) {
                state.triedEditKeys.delete(key);
                return true;
              }
              activeSnapshot = body.captureSnapshot({ navigationSampleRadius: 2 });
              remainingActions = state.limits.maxActions - state.used.actions;
              assertDispatchAllowed(state, signal);
            }
          }
        }
      }
      const effectiveEdits = Math.min(remainingEditCap, remainingActions);
      const entryTool = state.entryHeldDigTool;
      const tool = editAuth.tool;
      const mainInventoryTool = tool?.inventorySlot !== undefined &&
        (tool.inventorySlot < 36 || tool.inventorySlot > 44);
      let restoresEntryTool = false;
      if (mainInventoryTool && state.mainInventoryToolMoved) {
        // A bridge can select a different hotbar slot or swap the tool back into its original slot.
        if (heldItemOf(activeSnapshot).item?.name === tool.item ||
            inventorySlotOf(activeSnapshot, tool.inventorySlot).item?.name !== tool.item) {
          editAuth = { ...editAuth, tool: { item: tool.item } };
        }
      } else if (
        editAuth.dig &&
        editAuth.tool === undefined &&
        entryTool !== null &&
        state.actions.some(a => a.actionType === "place_cell" || a.actionType === "pillar_step") &&
        heldItemOf(activeSnapshot).item?.name !== entryTool
      ) {
        // Search the hotbar first and name the slot so duplicate stacks are unambiguous.
        const slot = Array.from({ length: 45 }, (_, i) => (i + 36) % 45).find(index => {
          const { item } = inventorySlotOf(activeSnapshot, index);
          return item !== null && item.name === entryTool && item.count > 0;
        });
        if (slot !== undefined) {
          editAuth = { ...editAuth, tool: { item: entryTool, inventorySlot: slot } };
          restoresEntryTool = true;
        }
      }
      const remainingDelegatedDistance =
        intent.kind === "explore"
          ? Math.max(0, intent.distance - project(intent.origin, intent.bearing, activeFeet).along)
          : horizontalDistance(activeFeet, travelTargetPoint!);
      const candidateProbeCells = localEditProbeCells(activeFeet, boundary.to, mode);
      let digCount = 0;
      let hasProtectedClearance = false;
      for (const cell of candidateProbeCells) {
        if (cell.role !== "clearance") continue;
        const block = observed.get(localEditCellKey(cell.position));
        if (block === undefined || block === null || AIR_BLOCKS.has(block) || FLUID_BLOCKS.has(block)) {
          continue;
        }
        digCount += 1;
        if (isProtectedEditBlock(block)) hasProtectedClearance = true;
      }
      const landingFeetBlock = observed.get(localEditCellKey({ x: tx, y: ty, z: tz }));
      const landingFeetSolid =
        landingFeetBlock !== undefined &&
        landingFeetBlock !== null &&
        !AIR_BLOCKS.has(landingFeetBlock) &&
        !FLUID_BLOCKS.has(landingFeetBlock) &&
        !REPLACEABLE_BLOCKS.has(landingFeetBlock);
      if (
        editAuth.dig &&
        !hasProtectedClearance &&
        digCount > 0 &&
        (landingFeetSolid || digCount > 1)
      ) {
        // Probe toward the delegated route end: the travel target, or the
        // explore end point derived from origin/bearing/distance. Both let a
        // <=4-block obstacle clear while a continuous rock face stops.
        const probeTarget =
          intent.kind === "travel"
            ? travelTargetPoint!
            : vec(
                intent.origin.x + intent.bearing.x * intent.distance,
                ty < fy
                  ? activeFeet.y - Math.max(1, Math.min(intent.maxDescent ?? 8, 8))
                  : ty > fy
                    ? activeFeet.y + Math.max(1, Math.min(intent.maxAscent ?? 8, 8))
                    : activeFeet.y,
                intent.origin.z + intent.bearing.z * intent.distance
              );
        const remainingDist3d = distance3d(activeFeet, probeTarget);
        const solidStepCapHit =
          landingFeetSolid &&
          remainingDist3d > THIN_BARRIER_MAX_DEPTH + 0.5 &&
          state.consecutiveSolidRockDigSteps >= THIN_BARRIER_MAX_DEPTH;
        const probeResult = solidStepCapHit
          ? {
              kind: "solid_terrain_ahead" as const,
              observedSolidDepth: state.consecutiveSolidRockDigSteps,
              direction: {
                x: Math.sign(tx - fx),
                y: Math.sign(ty - fy),
                z: Math.sign(tz - fz),
              },
            }
          : probeThinBarrierAhead({
              readBlocks: typeof body.readBlocks === "function" ? body.readBlocks.bind(body) : undefined,
              feet: activeFeet,
              to: boundary.to,
              target: probeTarget,
              digCount,
              landingFeetSolid,
              maxDepth: THIN_BARRIER_MAX_DEPTH,
            });
        if (probeResult.kind === "solid_terrain_ahead") {
          const remainingHoriz = round2(horizontalDistance(activeFeet, probeTarget));
          const remainingDy = round2(probeTarget.y - activeFeet.y);
          const { x: ux, y: uy, z: uz } = probeResult.direction;
          const editAction = intent.kind === "travel" ? "move.travel_to" : "move.explore_toward";
          const diag =
            `solid_terrain_ahead: >=${probeResult.observedSolidDepth} blocks solid rock along (${ux},${uy},${uz}) ` +
            `(horiz=${remainingHoriz}m, dy=${remainingDy}); ` +
            `${editAction} editAuthorization clears thin obstacles (<=${THIN_BARRIER_MAX_DEPTH}b) only — use block.excavate`;
          state.diagnostics.push(diag);
          if (
            state.lastEditDiagnostic === null ||
            (!hasActionFailure && !isHighSignalEditDiagnostic(state.lastEditDiagnostic))
          ) {
            state.lastEditDiagnostic = diag;
          }
          continue;
        }
      }
      const outcome = await attemptAuthorizedLocalEdit({
        body,
        snapshot: activeSnapshot,
        feet: activeFeet,
        boundary,
        mode,
        ascendingTarget,
        descendingTarget,
        allowStepDown,
        allowPillarStep: ascendingTarget && auth.place,
        auth: editAuth,
        restoresEntryTool: restoresEntryTool || mainInventoryTool,
        remainingEdits: effectiveEdits,
        remainingDelegatedDistance,
        protectedFootholds: state.descentTrail.map((entry) => entry.support),
        signal,
      });

      if (mainInventoryTool && outcome.actions.some(action => action.actionType === "mine_cell" && action.status === "completed")) {
        state.mainInventoryToolMoved = true;
      }
      if (outcome.actions.length > 0) actionAttempts += 1;
      state.actions.push(...outcome.actions);
      charge(state, { actions: outcome.actions.length });
      state.editsUsed += outcome.editsSpent;
      for (const action of outcome.actions) {
        lockUnresolved(action);
        if (typeof spatial.ingestActionResult === "function") {
          await spatial.ingestActionResult(action);
        }
      }
      if (outcome.applied) {
        state.lastEditDiagnostic = null;
        state.preservedRelayToolRefusal = null;
        if (
          landingFeetSolid &&
          outcome.actions.some(
            (action) => action.actionType === "mine_cell" && action.status === "completed"
          )
        ) {
          state.consecutiveSolidRockDigSteps += 1;
        }
        // Track the vertical history of successful local edits. `activeFeet`
        // is the stance the edit was dispatched from, after any centering. A
        // zero-dy edit leaves the last non-zero sign intact so a `+1 -> 0 ->
        // -1` sequence is still treated as a reversal.
        const editStepDy = ty - Math.floor(activeFeet.y);
        state.descentTrail = recordDescentStep(
          state.descentTrail,
          activeFeet,
          editStepDy
        );
        state.previousStepDy = nextPreviousStepDy(state.previousStepDy, editStepDy);
      } else if (outcome.diagnostic !== null) {
        if (isCallerToolRefusalDiagnostic(outcome.diagnostic)) {
          // Do not blacklist a real passable boundary across relay/fallback
          // passes when the only refusal was caller tool omission; otherwise a
          // later fallback drops the boundary and probes synthetic solid rock.
          state.triedEditKeys.delete(key);
        }
        state.diagnostics.push(outcome.diagnostic);
        const isActionFailure = outcome.actions.length > 0;
        const replacesTerrainProbe =
          !hasActionFailure &&
          isSpecificEditRefusalDiagnostic(outcome.diagnostic) &&
          (state.lastEditDiagnostic?.startsWith("solid_terrain_ahead:") === true ||
            state.lastEditDiagnostic?.startsWith("open_water_ahead:") === true);
        if (
          state.lastEditDiagnostic === null ||
          (isActionFailure && !hasActionFailure) ||
          replacesTerrainProbe ||
          (!hasActionFailure &&
            !isHighSignalEditDiagnostic(state.lastEditDiagnostic) &&
            isHighSignalEditDiagnostic(outcome.diagnostic))
        ) {
          state.lastEditDiagnostic = outcome.diagnostic;
          if (isActionFailure) hasActionFailure = true;
        }
      }
      assertScopeAndSignal(state, signal);
      if (outcome.applied) {
        if (auth.placeItem !== undefined && !editAuth.place) state.triedEditKeys.delete(key);
        const refreshCells = [
          ...(outcome.editedCells ?? []),
          { x: tx, y: ty - 1, z: tz },
          { x: tx, y: ty, z: tz },
          { x: tx, y: ty + 1, z: tz },
          ...(ty > fy ? [{ x: fx, y: fy + 2, z: fz }] : []),
          ...(ty < fy
            ? Array.from({ length: fy + 1 - ty + 1 }, (_, index) => ({ x: tx, y: fy + 1 - index, z: tz }))
            : []),
        ];
        const sampleCells = [...new Map(refreshCells.map(cell => [`${cell.x},${cell.y},${cell.z}`, cell])).values()].slice(0, 16);
        try {
          const fresh = body.captureSnapshot({ sampleCells });
          await ingest(state, fresh);
        } catch (error) {
          state.diagnostics.push(
            `post-edit snapshot refresh failed: ${String(error)}`
          );
        }
        discardRoute(state);
        assertScopeAndSignal(state, signal);
        return true;
      }
      if (outcome.budgetExhausted) {
        budgetStop = remainingActions < remainingEditCap ? "maxActions" : "edit_budget_exhausted";
        if (effectiveEdits === 0) break;
      }
    }
    if (
      budgetStop === undefined &&
      intent.kind === "travel" &&
      travelTargetPoint!.y > Math.floor(activeFeet.y) + 1 &&
      typeof body.readBlocks === "function"
    ) {
      const reconnect = findLocalPillarReconnect({
        readBlocks: body.readBlocks.bind(body),
        feet: activeFeet,
        target: travelTargetPoint!,
      });
      if (reconnect !== null) {
        const { pillarColumn, ledge, rise, pillarsNeeded, walkPath } = reconnect;
        const reconnectKey = `pillar-reconnect:${pillarColumn.x},${pillarColumn.y},${pillarColumn.z}->${ledge.x},${ledge.y},${ledge.z}`;
        const remainingEditCap = auth.maxEdits - state.editsUsed;
        const remainingActions = state.limits.maxActions - state.used.actions;
        const pillarCenter = vec(pillarColumn.x + 0.5, activeFeet.y, pillarColumn.z + 0.5);
        const needsWalk = walkPath.length > 0 || horizontalDistance(activeFeet, pillarCenter) > 0.25;
        const walkAllowed = !needsWalk || intent.allowedModes.includes("walk");
        const inv = inventoryCounts(activeSnapshot);
        const pillarItem = auth.place
          ? auth.bridgeItems.find((name) => (inv?.get(name) ?? 0) >= pillarsNeeded)
          : undefined;
        const canExecuteReconnect =
          !state.triedEditKeys.has(reconnectKey) &&
          auth.place &&
          pillarItem !== undefined &&
          typeof body.actions.pillarStep === "function" &&
          walkAllowed &&
          remainingEditCap >= pillarsNeeded &&
          remainingActions >= pillarsNeeded + (needsWalk ? 1 : 0) &&
          (!needsWalk || state.used.segments < state.limits.maxSegments);

        if (canExecuteReconnect) {
          state.triedEditKeys.add(reconnectKey);
          let readyToPillar = true;
          if (needsWalk) {
            const waypoints = walkPath.length > 0
              ? walkPath.map((cell) => vec(cell.x + 0.5, activeFeet.y, cell.z + 0.5))
              : [pillarCenter];
            const walkPlan: SegmentPlan = Object.freeze({
              kind: "walk",
              direction: null,
              cells: waypoints.length,
              delta: vec(pillarCenter.x - activeFeet.x, 0, pillarCenter.z - activeFeet.z),
              expectedTo: pillarCenter,
              transitions: Object.freeze([]),
              waypoints: Object.freeze(waypoints),
            });
            const walkExec = await executePlan(state, walkPlan, activeFeet, signal, intent);
            if (walkExec === null) {
              state.triedEditKeys.delete(reconnectKey);
              return true;
            }
            throwIfFatalCenteringStop(walkExec.stopReason);
            const measure = walkExec.measure;
            if (
              measure?.feet == null ||
              measure.onGround !== true ||
              Math.floor(measure.feet.x) !== pillarColumn.x ||
              Math.floor(measure.feet.y) !== pillarColumn.y ||
              Math.floor(measure.feet.z) !== pillarColumn.z
            ) {
              readyToPillar = false;
            } else {
              state.lastMeasure = measure;
              activeFeet = measure.feet;
            }
          }
          if (readyToPillar) {
            const placedCells: MinecraftBlockPosition[] = [];
            let pillarFailed = false;
            for (let step = 0; step < pillarsNeeded; step += 1) {
              assertDispatchAllowed(state, signal);
              if (state.limits.maxActions - state.used.actions <= 0) {
                throw new NavigationStop("budget", "maxActions");
              }
              const beforeY = Math.floor(activeFeet.y);
              const receipt = await body.actions.pillarStep!({
                item: pillarItem,
                ...(signal === undefined ? {} : { signal }),
              });
              state.actions.push(receipt);
              charge(state, { actions: 1 });
              lockUnresolved(receipt);
              if (typeof spatial.ingestActionResult === "function") {
                await spatial.ingestActionResult(receipt);
              }
              if (receipt.status !== "completed") {
                const diag = `authorized pillarStep failed at (${pillarColumn.x},${beforeY},${pillarColumn.z}): ${receipt.summary || receipt.stopReason || receipt.status}`;
                state.diagnostics.push(diag);
                state.lastEditDiagnostic = diag;
                pillarFailed = true;
                break;
              }
              state.editsUsed += 1;
              placedCells.push({ x: pillarColumn.x, y: beforeY, z: pillarColumn.z });
              activeFeet = vec(pillarColumn.x + 0.5, beforeY + 1, pillarColumn.z + 0.5);
            }
            if (placedCells.length > 0) {
              if (!pillarFailed) state.lastEditDiagnostic = null;
              state.consecutiveSolidRockDigSteps = 0;
              state.descentTrail = [];
              state.previousStepDy = 1;
              const refreshCells: MinecraftBlockPosition[] = [
                ...placedCells,
                { x: pillarColumn.x, y: pillarColumn.y + placedCells.length, z: pillarColumn.z },
                { x: pillarColumn.x, y: pillarColumn.y + placedCells.length + 1, z: pillarColumn.z },
                { x: ledge.x, y: ledge.y - 1, z: ledge.z },
                ledge,
                { x: ledge.x, y: ledge.y + 1, z: ledge.z },
              ];
              const sampleCells = [...new Map(refreshCells.map((cell) => [`${cell.x},${cell.y},${cell.z}`, cell])).values()].slice(0, 16);
              try {
                const fresh = body.captureSnapshot({ sampleCells });
                await ingest(state, fresh);
              } catch (error) {
                state.diagnostics.push(`post-edit snapshot refresh failed: ${String(error)}`);
              }
              discardRoute(state);
              assertScopeAndSignal(state, signal);
              return true;
            }
          }
        } else if (!state.triedEditKeys.has(reconnectKey)) {
          const diag =
            `open_passage_overhead: reachable vertical opening at (${pillarColumn.x},${pillarColumn.y},${pillarColumn.z}) ` +
            `connects to open upper passage at (${ledge.x},${ledge.y},${ledge.z}) ` +
            `(+${rise}Y; needs ${pillarsNeeded} pillar block(s))`;
          state.diagnostics.push(diag);
          state.lastEditDiagnostic = diag;
        }
      }
    }
    if (budgetStop !== undefined) throw new NavigationStop("budget", budgetStop);
    if (
      ranked.length === 0 &&
      state.lastEditDiagnostic === null &&
      priorEditDiagnostic !== null
    ) {
      state.lastEditDiagnostic = priorEditDiagnostic;
    }
    return false;
  }

  /**
   * Re-reads the bounded cells around the selected search boundary and lets
   * the caller search again with that evidence. This is the navigation-level
   * equivalent of the old movement coordinator's `observeBoundary`: it never
   * picks a direction or destination, and a bounded number of attempts keeps
   * an unreadable region from becoming a loop.
   */
  async function observeSearchBoundary(
    state: RunState,
    intent: FrozenTravelIntent | FrozenExploreIntent,
    search: MinecraftRouteSearchResult,
    signal: AbortSignal
  ): Promise<boolean> {
    // An explicit "stop" policy also suppresses boundary re-reads; the caller
    // asked not to resolve an unknown frontier, not merely not to probe it.
    if (intent.kind === "explore" && intent.frontierPolicy === "stop") {
      return false;
    }
    // Boundary reads are frontier evidence attempts, so they share the
    // cumulative probe and surface-read budgets with the fallback probe.
    if (state.used.frontierProbes >= state.limits.maxFrontierProbes) {
      state.diagnostics.push(
        `frontier evidence budget exhausted (${state.used.frontierProbes}/${state.limits.maxFrontierProbes})`
      );
      return false;
    }
    const feet = state.lastMeasure?.feet;
    if (feet === null || feet === undefined) return false;
    // Travel never explores unobserved (UNKNOWN) terrain beyond the spatial
    // map; it only filters and refreshes already-observed STALE or INCOMPLETE
    // boundaries (including observed cells lacking full block-state properties),
    // strictly limited to that boundary's own cells.
    const selection =
      intent.kind === "travel"
        ? (() => {
            const staleBoundary = selectBoundaryForObservation(
              {
                ...search,
                boundaries: search.boundaries.filter(
                  (entry) =>
                    entry.status === "STALE" || entry.status === "INCOMPLETE"
                ),
              },
              feet,
              state.frontierObservationKeys
            );
            return {
              boundary: staleBoundary,
              missingDiagnostic: `no refreshable observed boundary at the reachable endpoint (${search.boundaries.length} boundaries)`,
              cells:
                staleBoundary === undefined
                  ? []
                  : staleBoundaryCells(staleBoundary),
            };
          })()
        : (() => {
            const exploreBoundary =
              selectBoundaryForObservation(
                search,
                feet,
                state.frontierObservationKeys
              ) ??
              (intent.maxLateral > 0
                ? search.prefix?.knownBlockerAhead
                : undefined);
            return {
              boundary: exploreBoundary,
              missingDiagnostic: `no observation-resolvable boundary at the reachable endpoint (${search.boundaries.length} boundaries)`,
              cells:
                exploreBoundary === undefined
                  ? []
                  : boundaryObservationCells({
                      boundary: exploreBoundary,
                      bearing: intent.bearing,
                      corridor: {
                        origin: intent.origin,
                        maxLateral: intent.maxLateral,
                      },
                    }),
            };
          })();
    if (selection.boundary === undefined) {
      state.diagnostics.push(selection.missingDiagnostic);
      return false;
    }
    const key = boundaryObservationKey(selection.boundary);
    if (state.frontierObservationKeys.has(key)) return false;
    const cells = selection.cells;
    if (cells.length === 0) return false;
    const remainingSurfaceReads = Math.max(
      0,
      state.limits.maxSurfaceReads - state.used.surfaceReads
    );
    if (cells.length > remainingSurfaceReads) {
      state.diagnostics.push(
        `boundary observation needs ${cells.length} surface reads; ${remainingSurfaceReads} remain`
      );
      return false;
    }

    state.frontierObservationKeys.add(key);
    charge(state, {
      frontierProbes: 1,
      surfaceReads: cells.length,
    });
    assertDispatchAllowed(state, signal);
    let snapshot: MinecraftObservationSnapshot;
    try {
      snapshot = body.captureSnapshot({ sampleCells: cells });
    } catch (error) {
      state.diagnostics.push(`boundary observation failed: ${String(error)}`);
      return false;
    }
    const summary = await ingest(state, snapshot);
    assertScopeAndSignal(state, signal);
    const changed = summary?.changedCells ?? 0;
    const accepted = summary?.accepted ?? 0;
    const refreshBoundary =
      selection.boundary.status === "STALE" ||
      selection.boundary.status === "INCOMPLETE";
    state.diagnostics.push(
      `observed ${cells.length} boundary cells (${key}); changed=${changed}; accepted=${accepted}`
    );
    return changed > 0 || (refreshBoundary && accepted > 0);
  }

  /**
   * World-floor Y used to prove that a drop has no observed support before
   * the dimension bottom. The End and Nether have no walkable floor below the
   * island/terrain height, so reaching this Y with no support is void edge.
   */
  function dimensionFloorY(dimension: string): number {
    const bare = dimension.replace(/^minecraft:/, "").trim().toLowerCase();
    return bare === "overworld" ? -64 : 0;
  }

  /** Reads observed block names for a bounded cell set without side effects. */
  function readObservedBlockNames(
    bodyPort: MinecraftNavigationBody,
    cells: readonly MinecraftNavigationVec3[]
  ): Map<string, string> {
    const names = new Map<string, string>();
    for (let offset = 0; offset < cells.length; offset += 16) {
      const slice = cells.slice(offset, offset + 16);
      let snapshot: MinecraftObservationSnapshot;
      try {
        snapshot = bodyPort.captureSnapshot({ sampleCells: slice });
      } catch {
        return names;
      }
      for (const observation of snapshot.observations) {
        if (observation.status !== "observed" || observation.subject.kind !== "block") continue;
        const position = observation.subject.position;
        if (!slice.some(cell =>
          cell.x === position.x && cell.y === position.y && cell.z === position.z
        )) continue;
        const sample = blockStateOfSample(observation, position);
        if (sample !== null) names.set(formatCell(position), sample.state.name);
      }
    }
    return names;
  }

  /**
   * Distinguishes a steep observed drop / void edge from an ordinary
   * unobserved frontier. Reads only the columns straight ahead and beside the
   * frozen bearing; it never moves, edits or changes the destination.
   */
  function exploreVoidEdgeDetail(
    state: RunState,
    intent: FrozenExploreIntent,
    feet: MinecraftNavigationVec3
  ): string | null {
    const stepX = intent.bearing.x > 0.35 ? 1 : intent.bearing.x < -0.35 ? -1 : 0;
    const stepZ = intent.bearing.z > 0.35 ? 1 : intent.bearing.z < -0.35 ? -1 : 0;
    if (stepX === 0 && stepZ === 0) return null;
    const bx = Math.floor(feet.x);
    const by = Math.floor(feet.y);
    const bz = Math.floor(feet.z);
    const dimension = state.scope?.dimension ?? body.readEnvironmentIdentity().dimension;
    const minY = dimensionFloorY(dimension);
    const lateralX = stepZ;
    const lateralZ = -stepX;
    const center = { x: bx + stepX, z: bz + stepZ };
    const columns = [
      { x: center.x, z: center.z, deep: true },
      { x: center.x + lateralX, z: center.z + lateralZ, deep: false },
      { x: center.x - lateralX, z: center.z - lateralZ, deep: false },
    ];
    // First read: body-level openness plus the next four cells down in each
    // column. Eighteen cells total, read in bounded capture chunks of 16.
    const cells: MinecraftNavigationVec3[] = [];
    for (const column of columns) {
      cells.push({ x: column.x, y: by + 1, z: column.z });
      cells.push({ x: column.x, y: by, z: column.z });
      for (let depth = 1; depth <= CLIFF_DROP_DEPTH; depth += 1) {
        cells.push({ x: column.x, y: by - depth, z: column.z });
      }
    }
    const names = readObservedBlockNames(body, cells);
    const isAirName = (name: string): boolean => AIR_BLOCKS.has(name.replace(/^minecraft:/, ""));
    const depthName = (column: { x: number; z: number }, depth: number): string | undefined =>
      names.get(formatCell({ x: column.x, y: by - depth, z: column.z }));
    for (const column of columns) {
      const feetName = names.get(formatCell({ x: column.x, y: by, z: column.z }));
      const headName = names.get(formatCell({ x: column.x, y: by + 1, z: column.z }));
      // The edge must be observed open at the body's own level.
      if (feetName === undefined || headName === undefined ||
          !isAirName(feetName) || !isAirName(headName)) continue;
      let consecutiveAir = 0;
      let sawSupport = false;
      let sawUnobservedAboveFloor = false;
      let reachedFloorWithObservedAir = false;
      for (let depth = 1; depth <= CLIFF_DROP_DEPTH; depth += 1) {
        const y = by - depth;
        if (y < minY) {
          reachedFloorWithObservedAir = true;
          break;
        }
        const name = depthName(column, depth);
        if (name === undefined) {
          sawUnobservedAboveFloor = true;
          break;
        }
        if (!isAirName(name)) {
          sawSupport = true;
          break;
        }
        consecutiveAir += 1;
      }
      if (!sawSupport && consecutiveAir >= CLIFF_DROP_DEPTH) {
        return `void_edge: cliffDrop>=${CLIFF_DROP_DEPTH} below (${column.x},${by - 1},${column.z}) with no observed support`;
      }
      // Outside the overworld, reaching the dimension floor with every cell
      // down to minY observed air (no unobserved gap) proves a void edge.
      if (!column.deep || sawSupport || sawUnobservedAboveFloor ||
          dimension.replace(/^minecraft:/, "") === "overworld") continue;
      if (reachedFloorWithObservedAir) {
        return `void_edge: no observed support from (${column.x},${by - 1},${column.z}) down to dimension floor y=${minY}`;
      }
    }
    return null;
  }

  async function handleExploreNoPath(
    state: RunState,
    intent: FrozenExploreIntent,
    searchStatus: MinecraftRouteSearchResult["status"],
    signal: AbortSignal
  ): Promise<{ readonly status: string; readonly reason: string } | null> {
    const stop = searchStatus === "NO_PATH_IN_MEMORY"
      ? { status: "blocked", reason: "no_path_geometry" }
      : { status: "insufficient_evidence", reason: "unknown_boundary" };
    // A stop policy means "do not resolve the unknown frontier", so it also
    // suppresses the extra void-edge reads.
    if (intent.frontierPolicy === "stop") {
      return stop;
    }
    if (state.used.frontierProbes >= state.limits.maxFrontierProbes) {
      return { status: "budget", reason: "maxFrontierProbes" };
    }
    const feet = state.lastMeasure?.feet;
    if (feet === null || feet === undefined) {
      return { status: "unavailable", reason: "measure_unavailable" };
    }
    if (searchStatus === "INSUFFICIENT_EVIDENCE") {
      const remainingReads = state.limits.maxSurfaceReads - state.used.surfaceReads;
      // The probe is 18 cells; skip it when it cannot fit the budget.
      if (remainingReads >= 18) {
        charge(state, { surfaceReads: 18 });
        const voidDetail = exploreVoidEdgeDetail(state, intent, feet);
        if (voidDetail !== null) {
          state.lastStopDetail = state.lastStopDetail !== null && state.lastStopDetail.length > 0
            ? truncateDetail(`${voidDetail}; ${state.lastStopDetail}`)
            : voidDetail;
          return { status: "blocked", reason: "no_path_geometry" };
        }
      }
    }
    const result: MinecraftRouteFrontierResult = await spatial.probeRouteFrontier({
      dim: state.scope?.dimension ?? body.readEnvironmentIdentity().dimension,
      origin: intent.origin,
      bearing: intent.bearing,
      maxLateral: intent.maxLateral,
      maxAlong: intent.distance,
      anchorY: feet.y,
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
    state.diagnostics.push(
      `frontier probe ${result.reason}; columns=${result.scan.columns} cells=${result.scan.cells}` +
        ` unknown=${result.scan.unknown} stale=${result.scan.stale}` +
        ` blocked=${result.scan.knownBlocked} unsupported=${result.scan.unsupported}` +
        ` notResident=${result.scan.notResident} truncated=${result.truncated}`
    );
    if (result.frontier === null || horizontalDistance(feet, result.frontier.feet) < 0.5) {
      if (
        result.frontier === null &&
        result.scan.knownBlocked > 0 &&
        result.scan.unknown === 0 &&
        result.scan.stale === 0 &&
        result.scan.notResident === 0
      ) {
        return { status: "blocked", reason: "no_path_geometry" };
      }
      return stop;
    }
    const frontierY = result.frontier.feet.y;
    if (
      (intent.maxDescent !== null && intent.origin.y - frontierY > intent.maxDescent) ||
      (intent.maxAscent !== null && frontierY - intent.origin.y > intent.maxAscent)
    ) {
      return stop;
    }
    const frontierKey = `${Math.floor(feet.x)},${Math.floor(feet.y)},${Math.floor(feet.z)}->${result.frontier.cell.x},${result.frontier.cell.y},${result.frontier.cell.z}`;
    if (state.triedFrontierKeys.has(frontierKey)) {
      return stop;
    }
    state.triedFrontierKeys.add(frontierKey);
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
        editAuthorization: null,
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
    if (unresolved !== null && autoReconcileUnknown) {
      await acknowledgeUnknownAction({
        actionId: unresolved.actionId,
        resolution: "confirmed_stopped",
      });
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
    const state = blankState(intentKey, null, prepared.limits, prepared.used, prepared.editsUsed);
    state.feetTargetOffsetChecked = request.continuation !== undefined;
    let status: MinecraftTravelStatus = "FAILED";
    let stopReason = "failed";
    let finalSnapshot: MinecraftObservationSnapshot | undefined;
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
        const stopOnHostileDistance = validateStopOnHostileDistance(request.stopOnHostileDistance);
        await runLoop(state, intent, controller, request.onProgress, stopOnHostileDistance);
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
          const detail = error instanceof Error ? error.message : String(error);
          state.lastStopDetail = truncateDetail(detail);
          state.diagnostics.push(`navigation failed: ${detail}`);
          status = "FAILED";
          stopReason = "unexpected_error";
        }
      }
      if (status !== "ARRIVED" && status !== "UNAVAILABLE" && status !== "BUSY") {
        finalSnapshot = refreshLastMeasure(state);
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
    const doorway = await nearbyDoorway(state, intent, status, finalSnapshot).catch((error: unknown) => {
      state.diagnostics.push(`doorway evidence unavailable: ${String(error)}`);
      return undefined;
    });
    return buildTravel(intent, state, status, stopReason, await cliffDropNote(state, intent, status), doorway);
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
      maxAscent: null,
      stop: Object.freeze({ kind: "distance" }),
      allowedModes: DEFAULT_TRAVEL_MODES,
      frontierPolicy: "probe",
      editAuthorization: null,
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
    if (unresolved !== null && autoReconcileUnknown) {
      await acknowledgeUnknownAction({
        actionId: unresolved.actionId,
        resolution: "confirmed_stopped",
      });
    }
    if (unresolved !== null) {
      return offlineExplore(request, intent, "BLOCKED", "unknown_recovery_required");
    }
    let resolvedIntent = intent;
    const preRunDiagnostics: string[] = [];
    if (request.origin !== undefined && start !== null) {
      const feet = start.measure.feet!;
      const drift = distance3d(request.origin, feet);
      const sameFeetCell =
        Number.isInteger(request.origin.x) &&
        Number.isInteger(request.origin.y) &&
        Number.isInteger(request.origin.z) &&
        request.origin.x === Math.floor(feet.x) &&
        request.origin.y === Math.floor(feet.y + 0.15) &&
        request.origin.z === Math.floor(feet.z);
      if (!sameFeetCell && drift > 1.0 && request.continuation === undefined) {
        if (drift <= 16.0) {
          resolvedIntent = Object.freeze({
            ...intent,
            origin: copyVec(feet),
          });
          preRunDiagnostics.push(
            `re-anchored stale explore origin (${request.origin.x},${request.origin.y},${request.origin.z}) (${drift.toFixed(1)}m from feet) to current position`
          );
        } else {
          return offlineExplore(
            request,
            intent,
            "FAILED",
            "intent_mismatch",
            `origin (${request.origin.x},${request.origin.y},${request.origin.z}) is ${drift.toFixed(1)}m from feet (${feet.x.toFixed(1)},${feet.y.toFixed(1)},${feet.z.toFixed(1)}); omit origin to start from current position`
          );
        }
      }
    }
    const intentKey = intentKeyOf(resolvedIntent);
    if (activeGuard()) {
      let limits = DEFAULT_NAVIGATION_LIMITS;
      try {
        limits = resolveNavigationLimits(request.budget);
      } catch {
        // The busy result reports defaults; validation of a new request is
        // performed only when no delegation is active.
      }
      return buildExplore(
        resolvedIntent,
        blankState(intentKey, null, limits, EMPTY_NAVIGATION_USAGE),
        "BUSY",
        "busy"
      );
    }
    const prepared = prepareContinuation(
      "explore",
      resolvedIntent.delegationId,
      request.continuation,
      intentKey,
      request.budget
    );
    if (!prepared.ok) {
      return offlineExplore(request, resolvedIntent, "FAILED", prepared.reason);
    }
    const controller = new AbortController();
    const externalAbort = () => {
      if (!controller.signal.aborted) controller.abort("cancelled");
    };
    request.signal?.addEventListener("abort", externalAbort, { once: true });
    active = {
      delegationId: resolvedIntent.delegationId,
      controller,
      reason: "cancelled",
    };
    const state = blankState(intentKey, null, prepared.limits, prepared.used, prepared.editsUsed);
    if (preRunDiagnostics.length > 0) {
      state.diagnostics.push(...preRunDiagnostics);
    }
    let status: MinecraftExploreStatus = "FAILED";
    let stopReason = "failed";
    let continuationScopeMismatch = false;
    let finalSnapshot: MinecraftObservationSnapshot | undefined;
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
        const stopOnHostileDistance = validateStopOnHostileDistance(request.stopOnHostileDistance);
        await runLoop(state, resolvedIntent, controller, request.onProgress, stopOnHostileDistance);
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
          const detail = error instanceof Error ? error.message : String(error);
          state.lastStopDetail = truncateDetail(detail);
          state.diagnostics.push(`navigation failed: ${detail}`);
          status = "FAILED";
          stopReason = "unexpected_error";
        }
      }
      if (status !== "EXPLORED" && status !== "UNAVAILABLE" && status !== "BUSY") {
        finalSnapshot = refreshLastMeasure(state);
      }
    } finally {
      request.signal?.removeEventListener("abort", externalAbort);
      active = null;
      const completed = status === "EXPLORED";
      if (completed) completedDelegations += 1;
      if (!continuationScopeMismatch) {
        retain(recordOf(resolvedIntent, state, completed));
      }
    }
    const feet = state.lastMeasure?.feet;
    const relay = (status === "BLOCKED" || status === "BUDGET_EXHAUSTED") && footprintMemory !== undefined &&
      !state.displacementUnknown && feet != null && state.scope !== null
      ? await nearbyFrontierRelay(footprintMemory, state.scope.dimension, resolvedIntent, feet).catch((error: unknown) => {
          state.diagnostics.push(`frontier relay evidence unavailable: ${String(error)}`);
          return undefined;
        })
      : undefined;
    const openings = await nearbyWallOpenings(state, status, stopReason).catch((error: unknown) => {
      state.diagnostics.push(`wall openings evidence unavailable: ${String(error)}`);
      return undefined;
    });
    const doorway = await nearbyDoorway(state, resolvedIntent, status, finalSnapshot).catch((error: unknown) => {
      state.diagnostics.push(`doorway evidence unavailable: ${String(error)}`);
      return undefined;
    });
    const enclosed = (() => {
      if (status !== "BLOCKED" || finalSnapshot === undefined || feet == null || typeof body.readBlocks !== "function") {
        return undefined;
      }
      const statusText = stringValue(finalSnapshot, "self.status_summary");
      if (statusText === null || !statusText.includes("sky=0")) return undefined;
      const fx = Math.floor(feet.x);
      const fy = Math.floor(feet.y + 0.15);
      const fz = Math.floor(feet.z);
      try {
        const probe = body.readBlocks(
          Array.from({ length: 4 }, (_, i) => ({ x: fx, y: fy + 2 + i, z: fz }))
        );
        const ceiling = probe.facts.find(
          (fact) =>
            fact.status === "observed" &&
            fact.block !== null &&
            !AIR_BLOCKS.has(fact.block) &&
            !FLUID_BLOCKS.has(fact.block)
        );
        return ceiling === undefined
          ? undefined
          : `enclosed(sky=0, ceiling=${ceiling.block}@y=${ceiling.position.y})`;
      } catch {
        return undefined;
      }
    })();
    return buildExplore(resolvedIntent, state, status, stopReason, relay, await cliffDropNote(state, resolvedIntent, status), openings, doorway, enclosed);
  }

  return Object.freeze({
    travelTo: runTravel,
    exploreToward: runExplore,
    cancel,
    acknowledgeUnknownAction,
    readDiagnostics,
  });
}
