/**
 * Feet/cell coordinate helpers for B09.
 *
 * Feet positions stay continuous; block cells are floored only at the
 * measurement boundary. Nothing here centers or snaps a requested target.
 */

import type {
  MinecraftCompassDirection,
  MinecraftNavigationVec3,
} from "./types.ts";

export const COMPASS_BEARINGS: Readonly<
  Record<MinecraftCompassDirection, { readonly x: number; readonly z: number }>
> = Object.freeze({
  N: Object.freeze({ x: 0, z: -1 }),
  NE: Object.freeze({ x: Math.SQRT1_2, z: -Math.SQRT1_2 }),
  E: Object.freeze({ x: 1, z: 0 }),
  SE: Object.freeze({ x: Math.SQRT1_2, z: Math.SQRT1_2 }),
  S: Object.freeze({ x: 0, z: 1 }),
  SW: Object.freeze({ x: -Math.SQRT1_2, z: Math.SQRT1_2 }),
  W: Object.freeze({ x: -1, z: 0 }),
  NW: Object.freeze({ x: -Math.SQRT1_2, z: -Math.SQRT1_2 }),
});

export function isFiniteVec3(value: unknown): value is MinecraftNavigationVec3 {
  if (value === null || typeof value !== "object") return false;
  const point = value as Record<string, unknown>;
  return (
    typeof point.x === "number" &&
    Number.isFinite(point.x) &&
    typeof point.y === "number" &&
    Number.isFinite(point.y) &&
    typeof point.z === "number" &&
    Number.isFinite(point.z)
  );
}

export function vec(
  x: number,
  y: number,
  z: number
): MinecraftNavigationVec3 {
  return Object.freeze({ x, y, z });
}

export function copyVec(point: MinecraftNavigationVec3): MinecraftNavigationVec3 {
  return vec(point.x, point.y, point.z);
}

export function addVec(
  point: MinecraftNavigationVec3,
  delta: MinecraftNavigationVec3
): MinecraftNavigationVec3 {
  return vec(point.x + delta.x, point.y + delta.y, point.z + delta.z);
}

export function horizontalDistance(
  a: MinecraftNavigationVec3,
  b: MinecraftNavigationVec3
): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/** A delta built from fractional feet is still integral within float error. */
export function isIntegralDelta(value: number): boolean {
  return Math.abs(value - Math.round(value)) <= 1e-6;
}

// A centered 0.6-block-wide body has 0.0125 blocks of clearance from an open door leaf.
export const MIN_SUBCELL_CENTERING_STEP = 0.01;

/** Adapter capability limit for same-axis jumps. */
export const MIN_JUMP_DISTANCE = 1;
export const MAX_JUMP_DISTANCE = 2;

/** Near landing tolerance for a single step/drop/jump transition. */
export const TARGET_SURFACE_Y_RANGE = 0.5625;

/** Walking can cross carpet and recessed floors without a separate movement mode. */
export const MAX_WALK_SURFACE_DELTA = 0.125;
export const FEET_CELL_SURFACE_TOLERANCE = 0.15;
export const MAX_WALK_STEP_HEIGHT = 1 + FEET_CELL_SURFACE_TOLERANCE;
export const MAX_FENCE_DISMOUNT_DROP = 1.5 + FEET_CELL_SURFACE_TOLERANCE;

/** A small 3D cell radius identifies one standing surface in the target column. */
export function needsCellSurfaceMatch(
  feet: MinecraftNavigationVec3, target: MinecraftNavigationVec3, radius: number
): boolean {
  if (Math.abs(feet.y - feetCellY(feet.y)) <= FEET_CELL_SURFACE_TOLERANCE) return false;
  const height = Math.abs(feet.y - target.y);
  if (radius < 1) return height > FEET_CELL_SURFACE_TOLERANCE;
  return Math.hypot(Math.floor(feet.x) - Math.floor(target.x), height,
    Math.floor(feet.z) - Math.floor(target.z)) > radius + 1e-9;
}

export function isCellCenteredHorizontal(point: MinecraftNavigationVec3): boolean {
  return Math.abs(point.x - (Math.floor(point.x) + 0.5)) <= 1e-6 &&
    Math.abs(point.z - (Math.floor(point.z) + 0.5)) <= 1e-6;
}

export function isSubCellCenteringMove(from: MinecraftNavigationVec3, to: MinecraftNavigationVec3): boolean {
  return isCellCenteredHorizontal(to) &&
    Math.abs(to.x - from.x) <= 0.85 && Math.abs(to.z - from.z) <= 0.85 &&
    horizontalDistance(from, to) >= MIN_SUBCELL_CENTERING_STEP - 1e-9;
}

export function isSubCellDropGeometry(from: MinecraftNavigationVec3, to: MinecraftNavigationVec3): boolean {
  const fall = from.y - to.y;
  return fall > 0 && fall <= MAX_FENCE_DISMOUNT_DROP && isSubCellCenteringMove(from, to);
}

/**
 * Matches a short dismount from a fractional-Y climbable suspension (e.g. a
 * vine or ladder mid-block) onto a centered solid surface at or directly below
 * the current block cell, including purely vertical dismounts when already centered.
 */
export function isSubCellClimbDismountGeometry(
  from: MinecraftNavigationVec3,
  to: MinecraftNavigationVec3
): boolean {
  const fall = from.y - to.y;
  return (
    from.y - Math.floor(from.y) > FEET_CELL_SURFACE_TOLERANCE &&
    fall > 0.05 &&
    fall <= 1.25 + FEET_CELL_SURFACE_TOLERANCE &&
    isCellCenteredHorizontal(to) &&
    Math.abs(to.x - from.x) <= 0.85 &&
    Math.abs(to.z - from.z) <= 0.85
  );
}

export function feetCellY(y: number): number {
  return Math.floor(y + FEET_CELL_SURFACE_TOLERANCE);
}

/** Near landing tolerance for a single step/drop/jump transition. */
export const LANDING_HORIZONTAL_TOLERANCE = 0.75;
export const LANDING_VERTICAL_TOLERANCE = 0.5;

export function landingReached(
  measured: MinecraftNavigationVec3,
  expected: MinecraftNavigationVec3
): boolean {
  return (
    horizontalDistance(measured, expected) <= LANDING_HORIZONTAL_TOLERANCE &&
    Math.abs(measured.y - expected.y) <= LANDING_VERTICAL_TOLERANCE
  );
}

export function distance3d(
  a: MinecraftNavigationVec3,
  b: MinecraftNavigationVec3
): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function project(
  origin: MinecraftNavigationVec3,
  bearing: { readonly x: number; readonly z: number },
  point: MinecraftNavigationVec3
): { readonly along: number; readonly lateral: number } {
  const dx = point.x - origin.x;
  const dz = point.z - origin.z;
  return Object.freeze({
    along: dx * bearing.x + dz * bearing.z,
    lateral: Math.abs(dx * bearing.z - dz * bearing.x),
  });
}

/** Maps one integer step to the eight-value compass vocabulary. */
export function compassOfDelta(
  dx: number,
  dz: number
): MinecraftCompassDirection | null {
  if (!Number.isInteger(dx) || !Number.isInteger(dz)) return null;
  if (Math.abs(dx) > 1 || Math.abs(dz) > 1 || (dx === 0 && dz === 0)) {
    return null;
  }
  if (dx === 0) return dz < 0 ? "N" : "S";
  if (dz === 0) return dx > 0 ? "E" : "W";
  if (dx > 0) return dz < 0 ? "NE" : "SE";
  return dz < 0 ? "NW" : "SW";
}

export function yawToward(
  from: MinecraftNavigationVec3,
  to: MinecraftNavigationVec3
): number {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  return Math.atan2(-dx, -dz);
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function sameCell(
  a: MinecraftNavigationVec3,
  b: MinecraftNavigationVec3
): boolean {
  return (
    Math.floor(a.x) === Math.floor(b.x) &&
    feetCellY(a.y) === feetCellY(b.y) &&
    Math.floor(a.z) === Math.floor(b.z)
  );
}

/**
 * Arrival distance in source semantics: horizontal coordinates are floored;
 * `3d` compares standing feet cell Y (`feetCellY`) so recessed floors stay in their cell.
 */
export function arrivalDistance(
  requested: MinecraftNavigationVec3,
  metric: "horizontal" | "3d",
  measured: MinecraftNavigationVec3
): number {
  const horizontal = Math.hypot(
    Math.floor(measured.x) - Math.floor(requested.x),
    Math.floor(measured.z) - Math.floor(requested.z)
  );
  return metric === "horizontal"
    ? horizontal
    : Math.hypot(
        horizontal,
        feetCellY(measured.y) - feetCellY(requested.y)
      );
}

export function cellTargetStance(
  cell: { readonly x: number; readonly z: number; readonly footY: number },
  from: MinecraftNavigationVec3,
  options?: { readonly alignToCenter?: boolean }
): MinecraftNavigationVec3 {
  if (options?.alignToCenter === true) {
    return vec(Math.floor(cell.x) + 0.5, cell.footY, Math.floor(cell.z) + 0.5);
  }
  return vec(
    from.x + (Math.floor(cell.x) - Math.floor(from.x)),
    cell.footY,
    from.z + (Math.floor(cell.z) - Math.floor(from.z))
  );
}
