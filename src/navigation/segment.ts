/**
 * Segment planning over a bounded route candidate.
 *
 * A plan is a bounded walk window or a single non-walk transition. Walk
 * windows preserve the measured horizontal offset on flat terrain and can
 * follow the route's centered lattice on elevation changes.
 */

import {
  compassOfDelta,
  horizontalDistance,
  isCellCenteredHorizontal,
  isIntegralDelta,
  isSubCellCenteringMove,
  isSubCellClimbDismountGeometry,
  isSubCellDropGeometry,
  vec,
  MAX_JUMP_DISTANCE,
  MAX_WALK_SURFACE_DELTA,
  MAX_WALK_STEP_HEIGHT,
  FEET_CELL_SURFACE_TOLERANCE,
  MIN_JUMP_DISTANCE,
  MIN_SUBCELL_CENTERING_STEP,
} from "./coordinates.ts";
import type {
  MinecraftCompassDirection,
  MinecraftNavigationMode,
  MinecraftNavigationVec3,
} from "./types.ts";
import type {
  MinecraftRouteSearchResult,
  MinecraftRouteTransition,
} from "../spatial/navigation-types.ts";

const MAX_STEP_UPS_PER_WINDOW = 6;
const MAX_LADDER_SEGMENT_CELLS = 8;
/**
 * Matches recessed full-surface blocks such as dirt_path/farmland (-0.0625)
 * and soul_sand/mud (-0.125) when stepping onto a full block (+1.0625/+1.125)
 * or dropping onto one (-4.0625/-4.125).
 */
const DEPRESSED_SURFACE_TOLERANCE = FEET_CELL_SURFACE_TOLERANCE;

export interface SegmentPlan {
  readonly kind: MinecraftNavigationMode;
  readonly direction: MinecraftCompassDirection | null;
  readonly cells: number;
  readonly delta: MinecraftNavigationVec3;
  readonly expectedTo: MinecraftNavigationVec3;
  readonly transitions: readonly MinecraftRouteTransition[];
  /**
   * Re-anchored absolute waypoints for a multi-cell continuous walk window,
   * including turns and (when enabled) 1-block step-up/step-down transitions.
   * Absent for single move_step and non-walk plans.
   */
  readonly waypoints?: readonly MinecraftNavigationVec3[];
  /** True when any transition in the waypoint window steps up 1 block. */
  readonly hasStepUp?: boolean;
  /** True when any transition in the waypoint window steps down 1 block. */
  readonly hasStepDown?: boolean;
}

export interface TransitionDelta {
  readonly dx: number;
  readonly dy: number;
  readonly dz: number;
}

export function transitionDelta(
  transition: MinecraftRouteTransition
): TransitionDelta | null {
  const dx = transition.to.x - transition.from.x;
  const dy = transition.to.y - transition.from.y;
  const dz = transition.to.z - transition.from.z;
  if (!isIntegralDelta(dx) || !isIntegralDelta(dz)) return null;
  // Fractional feet produce values like 1.0000000000000002; every downstream
  // geometry check compares against integers, so normalize the delta.
  return { dx: Math.round(dx), dy, dz: Math.round(dz) };
}

export function isSubCellCenteringWalk(transition: MinecraftRouteTransition): boolean {
  return transition.kind === "walk" && Math.abs(transition.to.y - transition.from.y) <= 1e-6 &&
    isSubCellCenteringMove(transition.from, transition.to);
}

export function isSubCellCenteringDrop(transition: Pick<MinecraftRouteTransition, "kind" | "from" | "to">): boolean {
  return transition.kind === "drop" && isSubCellDropGeometry(transition.from, transition.to);
}

export function isSubCellClimbDismount(transition: Pick<MinecraftRouteTransition, "kind" | "from" | "to">): boolean {
  return transition.kind === "ladder" && isSubCellClimbDismountGeometry(transition.from, transition.to);
}

/**
 * A declared backend transition this body controller cannot consume yet.
 * Returning a reason stops the delegation with a capability limit instead of
 * re-searching the same unsupported candidate until the replan budget dies.
 */
export function segmentUnsupportedReason(
  transition: MinecraftRouteTransition
): string | null {
  if (
    isSubCellCenteringWalk(transition) ||
    isSubCellCenteringDrop(transition) ||
    isSubCellClimbDismount(transition)
  ) return null;
  const delta = transitionDelta(transition);
  if (delta === null) return "non_integer_horizontal";
  const horizontal = Math.abs(delta.dx) + Math.abs(delta.dz);
  const unitHorizontal =
    Math.abs(delta.dx) <= 1 &&
    Math.abs(delta.dz) <= 1 &&
    !(delta.dx === 0 && delta.dz === 0);
  switch (transition.kind) {
    case "walk":
      return Math.abs(delta.dy) <= MAX_WALK_SURFACE_DELTA + 1e-9 && unitHorizontal
        ? null
        : "walk_geometry";
    case "step":
      return delta.dy > 0 && delta.dy <= MAX_WALK_STEP_HEIGHT && unitHorizontal
        ? null
        : "step_geometry";
    case "drop":
      return delta.dy < 0 && delta.dy >= -(4 + DEPRESSED_SURFACE_TOLERANCE) && unitHorizontal
        ? null
        : "drop_geometry";
    case "jump":
      return Math.abs(delta.dy) < 1e-9 &&
        horizontal >= MIN_JUMP_DISTANCE &&
        horizontal <= MAX_JUMP_DISTANCE &&
        (delta.dx === 0 || delta.dz === 0)
        ? null
        : "jump_geometry";
    case "ladder": {
      const sameColumn = delta.dx === 0 && delta.dz === 0;
      const verticalSpan = Math.abs(delta.dy);
      if (sameColumn) {
        return verticalSpan > 1e-6 && verticalSpan <= 1.25 + DEPRESSED_SURFACE_TOLERANCE
          ? null
          : "ladder_geometry";
      }
      return unitHorizontal && verticalSpan <= 1.25 + DEPRESSED_SURFACE_TOLERANCE
        ? null
        : "ladder_geometry";
    }
    default:
      return "unknown_kind";
  }
}

function stepLength(dx: number, dz: number): number {
  return Math.hypot(dx, dz);
}

export function isWalkWaypointDistance(
  length: number,
  minimum = MIN_SUBCELL_CENTERING_STEP
): boolean {
  return length >= minimum && length <= 2;
}

/**
 * Selects the next executable segment from a candidate. Returns null when the
 * candidate's first transition cannot be executed from the measured feet.
 */
export function planSegment(
  route: Pick<MinecraftRouteSearchResult, "transitions">,
  actualFeet: MinecraftNavigationVec3,
  maxSegmentDistance: number
): SegmentPlan | null {
  const first = route.transitions[0];
  if (first === undefined) return null;
  if (isSubCellClimbDismount(first)) {
    const waypoint = vec(first.to.x, first.to.y, first.to.z);
    if (
      !isSubCellClimbDismountGeometry(actualFeet, waypoint) ||
      Math.hypot(waypoint.x - actualFeet.x, waypoint.y - actualFeet.y, waypoint.z - actualFeet.z) >
        maxSegmentDistance + 1e-9
    ) {
      return null;
    }
    return Object.freeze({
      kind: "ladder",
      direction: null,
      cells: 1,
      delta: vec(waypoint.x - actualFeet.x, waypoint.y - actualFeet.y, waypoint.z - actualFeet.z),
      expectedTo: waypoint,
      transitions: Object.freeze([first]),
    });
  }
  const centeringDrop = isSubCellCenteringDrop(first);
  if (isSubCellCenteringWalk(first) || centeringDrop) {
    const length = horizontalDistance(actualFeet, first.to);
    const fall = actualFeet.y - first.to.y;
    if (
      length > maxSegmentDistance + 1e-9 || !isWalkWaypointDistance(length) ||
      (centeringDrop ? !isSubCellCenteringDrop({ ...first, from: actualFeet }) : Math.abs(fall) > DEPRESSED_SURFACE_TOLERANCE)
    ) return null;
    const waypoint = vec(first.to.x, first.to.y, first.to.z);
    if (centeringDrop && fall > MAX_WALK_STEP_HEIGHT) {
      return Object.freeze({
        kind: "drop",
        direction: null,
        cells: 1,
        delta: vec(waypoint.x - actualFeet.x, -fall, waypoint.z - actualFeet.z),
        expectedTo: waypoint,
        transitions: Object.freeze([first]),
      });
    }
    return Object.freeze({
      kind: "walk",
      direction: null,
      cells: 1,
      delta: vec(0, 0, 0),
      expectedTo: waypoint,
      transitions: Object.freeze([first]),
      waypoints: Object.freeze([waypoint]),
      ...(centeringDrop ? { hasStepDown: true } : {}),
    });
  }
  const firstDelta = transitionDelta(first);
  if (firstDelta === null) return null;
  if (segmentUnsupportedReason(first) !== null) return null;
  if (first.kind === "ladder") {
    const sameColumn = firstDelta.dx === 0 && firstDelta.dz === 0;
    if (!sameColumn) {
      return Object.freeze({
        kind: "ladder",
        direction: compassOfDelta(firstDelta.dx, firstDelta.dz),
        cells: 1,
        delta: vec(firstDelta.dx, firstDelta.dy, firstDelta.dz),
        expectedTo: vec(first.to.x, first.to.y, first.to.z),
        transitions: Object.freeze([first]),
      });
    }
    const verticalSign = Math.sign(firstDelta.dy);
    const maxCells = Math.min(
      MAX_LADDER_SEGMENT_CELLS,
      Math.max(1, Math.floor(maxSegmentDistance))
    );
    const transitions: MinecraftRouteTransition[] = [];
    const waypoints: MinecraftNavigationVec3[] = [];
    let expectedFrom = first.from;
    let totalDy = 0;
    for (const transition of route.transitions) {
      if (transitions.length >= maxCells) break;
      if (transition.kind !== "ladder") break;
      const delta = transitionDelta(transition);
      if (
        delta === null ||
        delta.dx !== 0 ||
        delta.dz !== 0 ||
        Math.sign(delta.dy) !== verticalSign ||
        segmentUnsupportedReason(transition) !== null
      ) {
        break;
      }
      if (
        transitions.length > 0 &&
        (Math.abs(transition.from.x - expectedFrom.x) > 1e-6 ||
          Math.abs(transition.from.y - expectedFrom.y) > 1e-6 ||
          Math.abs(transition.from.z - expectedFrom.z) > 1e-6)
      ) {
        break;
      }
      if (
        Math.abs(totalDy + delta.dy) > maxSegmentDistance + 1e-9 &&
        transitions.length > 0
      ) {
        break;
      }
      transitions.push(transition);
      waypoints.push(vec(transition.to.x, transition.to.y, transition.to.z));
      expectedFrom = transition.to;
      totalDy += delta.dy;
    }
    if (transitions.length === 0) return null;
    const lastWaypoint = waypoints[waypoints.length - 1]!;
    return Object.freeze({
      kind: "ladder",
      direction: null,
      cells: transitions.length,
      delta: vec(0, totalDy, 0),
      expectedTo: lastWaypoint,
      transitions: Object.freeze(transitions),
      waypoints: Object.freeze(waypoints),
    });
  }
  if (first.kind !== "walk") {
    return Object.freeze({
      kind: first.kind,
      direction: compassOfDelta(firstDelta.dx, firstDelta.dz),
      cells: 1,
      delta: vec(firstDelta.dx, firstDelta.dy, firstDelta.dz),
      expectedTo: vec(
        actualFeet.x + firstDelta.dx,
        actualFeet.y + firstDelta.dy,
        actualFeet.z + firstDelta.dz
      ),
      transitions: Object.freeze([first]),
    });
  }
  const direction = compassOfDelta(firstDelta.dx, firstDelta.dz);
  if (direction === null) return null;
  const length = stepLength(firstDelta.dx, firstDelta.dz);
  const maxCells = Math.max(1, Math.floor(maxSegmentDistance / length));
  const transitions: MinecraftRouteTransition[] = [];
  for (const transition of route.transitions) {
    if (transitions.length >= maxCells) break;
    if (transition.kind !== "walk") break;
    const delta = transitionDelta(transition);
    if (
      delta === null ||
      Math.abs(delta.dy) >= 1e-9 ||
      delta.dx !== firstDelta.dx ||
      delta.dz !== firstDelta.dz ||
      segmentUnsupportedReason(transition) !== null
    ) {
      break;
    }
    // `planned` is relative to the actual measured feet, so the expected
    // integer offset must be relative too.
    const expectedX = delta.dx * (transitions.length + 1);
    const expectedZ = delta.dz * (transitions.length + 1);
    const plannedX = transition.to.x - actualFeet.x;
    const plannedZ = transition.to.z - actualFeet.z;
    if (
      Math.abs(expectedX - plannedX) > 0.75 ||
      Math.abs(expectedZ - plannedZ) > 0.75 ||
      Math.floor(actualFeet.x + expectedX) !== Math.floor(transition.to.x) ||
      Math.floor(actualFeet.z + expectedZ) !== Math.floor(transition.to.z)
    ) {
      break;
    }
    transitions.push(transition);
  }
  if (transitions.length === 0) return null;
  const cells = transitions.length;
  return Object.freeze({
    kind: "walk",
    direction,
    cells,
    delta: vec(firstDelta.dx, 0, firstDelta.dz),
    expectedTo: vec(
      actualFeet.x + firstDelta.dx * cells,
      actualFeet.y,
      actualFeet.z + firstDelta.dz * cells
    ),
    transitions: Object.freeze(transitions),
  });
}

/**
 * Groups consecutive unit walk transitions (and optionally 1-block step-up /
 * step-down transitions), including turns, into one bounded window. Waypoints
 * are re-anchored from the measured feet so the window starts where the body
 * actually is; the route's absolute connectivity is still required between
 * successive transitions.
 */
export function planWalkWindow(
  route: Pick<MinecraftRouteSearchResult, "transitions">,
  actualFeet: MinecraftNavigationVec3,
  maxSegmentDistance: number,
  maxCells: number,
  options?: {
    readonly allowElevationSteps?: boolean;
    readonly allowDropSteps?: boolean;
  }
): SegmentPlan | null {
  const allowElevation = options?.allowElevationSteps === true;
  const allowDrops = options?.allowDropSteps ?? allowElevation;
  const transitions: MinecraftRouteTransition[] = [];
  const waypoints: MinecraftNavigationVec3[] = [];
  let previousFeet = actualFeet;
  let total = 0;
  let stepUpCount = 0;
  let hasStepDown = false;
  for (const transition of route.transitions) {
    if (transitions.length >= maxCells) break;
    if (transition.kind === "step" && stepUpCount >= MAX_STEP_UPS_PER_WINDOW) break;
    const isSingleElevation =
      allowElevation &&
      (transition.kind === "step" ||
        (allowDrops &&
          transition.kind === "drop" &&
          Math.abs(transition.to.y - transition.from.y) <= MAX_WALK_STEP_HEIGHT));
    if (transition.kind !== "walk" && !isSingleElevation) break;
    const delta = transitionDelta(transition);
    let waypoint: MinecraftNavigationVec3;
    let perchedStepDown = false;
    if (delta === null) {
      const canCenter = isSubCellCenteringWalk(transition)
        ? Math.abs(transition.to.y - previousFeet.y) <= DEPRESSED_SURFACE_TOLERANCE
        : isSingleElevation && previousFeet.y - transition.to.y <= MAX_WALK_STEP_HEIGHT &&
          isSubCellCenteringDrop(transition) && isSubCellCenteringDrop({ ...transition, from: previousFeet });
      if (transitions.length !== 0 || !canCenter) break;
      waypoint = vec(transition.to.x, transition.to.y, transition.to.z);
    } else {
      if (segmentUnsupportedReason(transition) !== null) break;
      // When the body is perched on an adjacent slab/stair edge above the cell's
      // own floor, the planner emits a flat walk transition at the lower floor Y.
      // Anchor the first waypoint to that real floor height and enable step-down
      // so walk_waypoints preflight checks the bounded drop instead of rejecting
      // a phantom flat edge at the perched height.
      perchedStepDown =
        transitions.length === 0 &&
        allowDrops &&
        transition.kind === "walk" &&
        previousFeet.y > transition.to.y + FEET_CELL_SURFACE_TOLERANCE &&
        previousFeet.y - transition.to.y <= MAX_WALK_STEP_HEIGHT;
      const y = perchedStepDown ? transition.to.y : previousFeet.y + delta.dy;
      if (transition.kind === "walk" && stepUpCount === 0 && !hasStepDown && !perchedStepDown &&
          Math.abs(y - actualFeet.y) > FEET_CELL_SURFACE_TOLERANCE) break;
      const rawWaypoint = vec(previousFeet.x + delta.dx, y, previousFeet.z + delta.dz);
      const leavesTargetCell =
        Math.floor(rawWaypoint.x) !== Math.floor(transition.to.x) ||
        Math.floor(rawWaypoint.z) !== Math.floor(transition.to.z);
      const centered =
        (isSingleElevation || perchedStepDown || leavesTargetCell) &&
        isCellCenteredHorizontal(transition.from) &&
        isCellCenteredHorizontal(transition.to) &&
        isWalkWaypointDistance(horizontalDistance(previousFeet, transition.to));
      if (leavesTargetCell && !centered) break;
      waypoint = centered
        ? vec(transition.to.x, y, transition.to.z)
        : rawWaypoint;
    }
    const length = horizontalDistance(previousFeet, waypoint);
    if (!isWalkWaypointDistance(length) || total + length > maxSegmentDistance + 1e-9) break;
    const previous = transitions[transitions.length - 1];
    if (
      previous !== undefined &&
      (previous.to.x !== transition.from.x ||
        previous.to.y !== transition.from.y ||
        previous.to.z !== transition.from.z)
    ) {
      break;
    }
    previousFeet = waypoint;
    total += length;
    if (transition.kind === "step") stepUpCount += 1;
    if (transition.kind === "drop" || perchedStepDown) hasStepDown = true;
    transitions.push(transition);
    waypoints.push(waypoint);
  }
  if (transitions.length === 0) return null;
  return Object.freeze({
    kind: "walk",
    direction: null,
    cells: transitions.length,
    delta: vec(0, 0, 0),
    expectedTo: waypoints[waypoints.length - 1]!,
    transitions: Object.freeze(transitions),
    waypoints: Object.freeze(waypoints),
    ...(stepUpCount > 0 ? { hasStepUp: true } : {}),
    ...(hasStepDown ? { hasStepDown: true } : {}),
  });
}

export function walkVerificationEndpoints(
  plan: SegmentPlan,
  actualFeet: MinecraftNavigationVec3
): readonly {
  readonly from: MinecraftNavigationVec3;
  readonly to: MinecraftNavigationVec3;
}[] {
  const endpoints: { from: MinecraftNavigationVec3; to: MinecraftNavigationVec3 }[] = [];
  for (let index = 1; index <= plan.cells; index += 1) {
    endpoints.push({
      from: vec(
        actualFeet.x + plan.delta.x * (index - 1),
        actualFeet.y,
        actualFeet.z + plan.delta.z * (index - 1)
      ),
      to: vec(
        actualFeet.x + plan.delta.x * index,
        actualFeet.y,
        actualFeet.z + plan.delta.z * index
      ),
    });
  }
  return Object.freeze(endpoints);
}
