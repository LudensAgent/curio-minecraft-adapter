/**
 * Bounded cells worth re-reading when a route search stops on an evidence gap.
 *
 * A search boundary is an edge between two stance positions. Re-reading only
 * the far stance is not enough: the cell beyond it decides whether the edge is
 * a frontier or a wall, and a missing support surface needs its whole column.
 * The selection is deterministic, bounded and side-effect free; it never reads
 * the world, chooses a route or changes the delegated direction.
 */

import type {
  MinecraftRouteBoundary,
  MinecraftRouteBoundaryStatus,
  MinecraftRouteSearchResult,
} from "../spatial/navigation-types.ts";
import { project } from "./coordinates.ts";
import type { MinecraftNavigationVec3 } from "./types.ts";

export const MAX_BOUNDARY_OBSERVATION_CELLS = 16;

/**
 * Only these statuses can be turned into usable evidence by reading blocks.
 * A known blocker is not "resolved" by re-reading the same wall; its sides
 * are handled separately when the delegation authorizes lateral movement.
 */
const OBSERVATION_RESOLVABLE_STATUSES: ReadonlySet<MinecraftRouteBoundaryStatus> =
  new Set(["UNKNOWN", "STALE", "INCOMPLETE"]);

interface Bearing {
  readonly x: number;
  readonly z: number;
}

interface BoundaryObservationCorridor {
  readonly origin: MinecraftNavigationVec3;
  readonly maxLateral: number;
}

export interface BoundaryObservationInput {
  readonly boundary: MinecraftRouteBoundary;
  /** Frozen delegation bearing, used for the step fallback and side filtering. */
  readonly bearing: Bearing;
  /** When present, side probes outside the delegated lateral corridor are skipped. */
  readonly corridor?: BoundaryObservationCorridor;
}

interface Step {
  readonly x: number;
  readonly z: number;
  readonly y: number;
}

function cellOf(position: MinecraftNavigationVec3): MinecraftNavigationVec3 {
  return {
    x: Math.floor(position.x),
    y: Math.floor(position.y),
    z: Math.floor(position.z),
  };
}

function keyOf(cell: MinecraftNavigationVec3): string {
  return `${cell.x},${cell.y},${cell.z}`;
}

/** A stance is the block cell the body's feet occupy. */
function withinCorridor(
  stance: MinecraftNavigationVec3,
  corridor: BoundaryObservationCorridor | undefined,
  bearing: Bearing
): boolean {
  if (corridor === undefined) return true;
  const { lateral } = project(corridor.origin, bearing, {
    x: stance.x + 0.5,
    y: 0,
    z: stance.z + 0.5,
  });
  return lateral <= corridor.maxLateral + 0.01;
}

function sign(value: number): number {
  return value > 0 ? 1 : value < 0 ? -1 : 0;
}

/**
 * The boundary's horizontal step, or the frozen bearing when the boundary is
 * a vertical/self edge. The vertical component is only used for a boundary
 * that stays in one column; a horizontal drop still extends horizontally.
 */
function stepOf(
  from: MinecraftNavigationVec3,
  to: MinecraftNavigationVec3,
  bearing: Bearing
): Step {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const dy = to.y - from.y;
  if (dx !== 0 || dz !== 0) {
    // Preserve both signs: a diagonal walk needs its corner columns, not
    // just the dominant axis.
    return { x: sign(dx), z: sign(dz), y: 0 };
  }
  if (dy !== 0) return { x: 0, z: 0, y: sign(dy) };
  return { x: sign(bearing.x), z: sign(bearing.z), y: 0 };
}

/**
 * Side stances worth reading around the far stance. A cardinal step reads its
 * two lateral neighbours; a diagonal step reads the two corner columns that
 * decide whether the diagonal is clear.
 */
function sideStances(
  to: MinecraftNavigationVec3,
  step: Step
): readonly MinecraftNavigationVec3[] {
  if (step.x !== 0 && step.z !== 0) {
    return [
      { x: to.x - step.x, y: to.y, z: to.z },
      { x: to.x, y: to.y, z: to.z - step.z },
    ];
  }
  return [
    { x: to.x - step.z, y: to.y, z: to.z + step.x },
    { x: to.x + step.z, y: to.y, z: to.z - step.x },
  ];
}

/**
 * Picks the evidence gap that actually stopped the reachable prefix.
 *
 * Boundaries from other nodes (lateral or behind the body) and known blockers
 * are not observable evidence gaps. Among the remaining candidates, the one
 * closest to the delegated search target wins, matching the old movement
 * coordinator's `boundaryAfter` rule.
 */
export function selectBoundaryForObservation(
  search: Pick<
    MinecraftRouteSearchResult,
    "boundaries" | "prefix" | "target"
  >,
  fallbackFeet: MinecraftNavigationVec3,
  excludeKeys?: ReadonlySet<string>
): MinecraftRouteBoundary | undefined {
  const endpoint = cellOf(search.prefix?.endpoint ?? fallbackFeet);
  const target = cellOf(search.target);
  const endpointKey = keyOf(endpoint);
  const closeness = (boundary: MinecraftRouteBoundary): number => {
    const to = cellOf(boundary.to);
    return (
      Math.abs(to.x - target.x) +
      Math.abs(to.z - target.z) +
      Math.abs(to.y - target.y) * 2
    );
  };
  const score = (boundary: MinecraftRouteBoundary): number => {
    const base = closeness(boundary);
    if (boundary.status !== "UNKNOWN") return base;
    const from = cellOf(boundary.from);
    const to = cellOf(boundary.to);
    const stepDistance = Math.max(
      Math.abs(to.x - from.x),
      Math.abs(to.z - from.z)
    );
    // A multi-block jump UNKNOWN boundary (stepDistance > 1) requires observing
    // the intermediate cell too; adding 1.5 lets an adjacent forward UNKNOWN
    // cell win first while still keeping a forward jump ahead of lateral or
    // backward adjacent cells, and keeps the sort comparator strictly transitive.
    return stepDistance > 1 ? base + 1.5 : base;
  };
  return search.boundaries
    .filter(
      (boundary) =>
        keyOf(cellOf(boundary.from)) === endpointKey &&
        OBSERVATION_RESOLVABLE_STATUSES.has(boundary.status) &&
        !(excludeKeys?.has(boundaryObservationKey(boundary)) ?? false)
    )
    .sort((a, b) => score(a) - score(b))[0];
}

/**
 * Ordered, de-duplicated cells for one boundary observation.
 *
 * Order is intentional: the far stance, the stance beyond it, the unknown
 * support column, the two side columns, then the near stance. The first
 * sixteen cells win, so a deep support column cannot crowd out the next
 * stance entirely.
 */
export function boundaryObservationCells(
  input: BoundaryObservationInput
): readonly MinecraftNavigationVec3[] {
  const { boundary, bearing, corridor } = input;
  const from = cellOf(boundary.from);
  const to = cellOf(boundary.to);
  const step = stepOf(from, to, bearing);
  const cells = new Map<string, MinecraftNavigationVec3>();

  const add = (cell: MinecraftNavigationVec3): void => {
    if (cells.size >= MAX_BOUNDARY_OBSERVATION_CELLS) return;
    cells.set(keyOf(cell), Object.freeze(cell));
  };
  const addStance = (stance: MinecraftNavigationVec3): void => {
    add({ x: stance.x, y: stance.y - 1, z: stance.z });
    add({ x: stance.x, y: stance.y, z: stance.z });
    add({ x: stance.x, y: stance.y + 1, z: stance.z });
  };

  // Explicit evidence-gate cells are prioritized first so a freshness or
  // coverage rejection refreshes the exact voxels that blocked the edge.
  if (boundary.evidenceCells !== undefined) {
    for (const cell of boundary.evidenceCells) {
      add(cellOf(cell));
    }
  }

  // The far stance decides whether the searched edge is open at all.
  addStance(to);

  // Collect any overhanging footprint columns when the boundary carries
  // fractional feet coordinates (0.6-wide body AABB overhangs adjacent cells).
  const overhangColumns: { readonly x: number; readonly z: number }[] = [];
  if (!Number.isInteger(boundary.to.x) || !Number.isInteger(boundary.to.z)) {
    const halfWidth = 0.3;
    const eps = 1e-9;
    const minX = Math.floor(boundary.to.x - halfWidth + eps);
    const maxX = Math.floor(boundary.to.x + halfWidth - eps);
    const minZ = Math.floor(boundary.to.z - halfWidth + eps);
    const maxZ = Math.floor(boundary.to.z + halfWidth - eps);
    for (let cx = minX; cx <= maxX; cx += 1) {
      for (let cz = minZ; cz <= maxZ; cz += 1) {
        if (cx === to.x && cz === to.z) continue;
        overhangColumns.push({ x: cx, z: cz });
      }
    }
  }

  // A boundary without a support surface needs the scanned column bottom
  // (minY = fromY - maxDrop - 1) across the body footprint before spending the
  // remaining 16-cell budget on beyond/side probes.
  if (boundary.supportColumn !== undefined) {
    const { minY, maxY } = boundary.supportColumn;
    add({ x: to.x, y: minY, z: to.z });
    for (const col of overhangColumns) {
      add({ x: col.x, y: minY, z: col.z });
    }
    for (let y = maxY; y > minY; y -= 1) {
      add({ x: to.x, y, z: to.z });
    }
  }

  for (const col of overhangColumns) {
    addStance({ x: col.x, y: to.y, z: col.z });
  }

  // One stance beyond the boundary: this is the cell the old frontier probe
  // skipped, and the one that turns "unknown edge" into "known next stance".
  // The boundary itself is search-authorized; the stance beyond it is only
  // read when it stays inside the delegated lateral corridor.
  const beyond = {
    x: to.x + step.x,
    y: to.y + step.y,
    z: to.z + step.z,
  };
  if (withinCorridor(beyond, corridor, bearing)) addStance(beyond);

  // Side columns catch a detour around a known blocker without changing the
  // delegated bearing.
  if (step.x !== 0 || step.z !== 0) {
    for (const side of sideStances(to, step)) {
      if (withinCorridor(side, corridor, bearing)) addStance(side);
    }
  }

  // The near stance is least likely to be new, so it is last.
  addStance(from);

  return Object.freeze([...cells.values()]);
}

/** Stable identity for one boundary attempt inside a run. */
export function boundaryObservationKey(
  boundary: MinecraftRouteBoundary
): string {
  return [
    boundary.from.x,
    boundary.from.y,
    boundary.from.z,
    boundary.to.x,
    boundary.to.y,
    boundary.to.z,
    boundary.status,
  ].join(":");
}
