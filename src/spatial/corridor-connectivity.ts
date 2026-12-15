import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import type {
  MinecraftCorridorEntryFact,
  MinecraftCorridorProximityFact,
  MinecraftCorridorRelayPlan,
  MinecraftRouteVec3,
} from "./navigation-types.ts";

export type CorridorEntryConnectivity = "yes" | "no" | "unknown";

export interface CorridorConnectivityPort {
  readonly resolveCorridorRelays?: (request: {
    readonly dim: string;
    readonly from: MinecraftRouteVec3;
    readonly to: MinecraftRouteVec3;
    readonly allowFluid?: boolean;
  }) => MinecraftCorridorRelayPlan | null;
  readonly queryNearestCorridor?: (request: {
    readonly dim: string;
    readonly target: MinecraftRouteVec3;
    readonly reference?: MinecraftRouteVec3;
    readonly maxRadius?: number;
  }) => MinecraftCorridorProximityFact | null;
}

const IMMEDIATE_ENTRY_DISTANCE = 2;
const START_LATTICE_SNAP_RADIUS = 3.5;
const RELAY_REACH_TOLERANCE = 6;

/**
 * Returns true when a measured corridor component descends at least `minDrop`
 * blocks from its reference-nearest entry down to its lowest cell. Rejects
 * uphill corridors whose closest cell is also the component bottom (`entry.y === bottom.y`).
 */
export function isRealDescentCorridor(
  fact: Pick<MinecraftCorridorEntryFact, "entry" | "bottom" | "minY" | "maxY">,
  minDrop = 10
): boolean {
  if (fact.bottom !== undefined) {
    return fact.entry.y - fact.bottom.y >= minDrop;
  }
  return fact.maxY - fact.minY >= minDrop;
}

export function rankCorridorEntryConnectivity(
  connectivity: CorridorEntryConnectivity
): 0 | 1 | 2 {
  if (connectivity === "yes") return 0;
  if (connectivity === "unknown") return 1;
  return 2;
}

/**
 * Builds a pure connectivity classifier from `from` to candidate corridor
 * entries in `dim`. When `from` is not anchored on any recorded corridor cell,
 * non-adjacent entries remain `"unknown"` so off-corridor callers are not
 * falsely told an entrance is disconnected.
 */
export function createCorridorEntryConnectivityChecker(
  spatial: CorridorConnectivityPort | undefined,
  dim: string,
  from: MinecraftRouteVec3 | null | undefined,
  options?: {
    /**
     * When `from` is a solid hub block anchor (e.g. a bed or portal frame) rather
     * than a standing feet cell, snap `from` to the nearest recorded corridor cell
     * within `3.5m` so solid-block self-intersection does not block start lookup.
     */
    readonly snapAnchorToCorridor?: boolean;
  }
): (entry: MinecraftBlockPosition) => CorridorEntryConnectivity {
  if (
    spatial === undefined ||
    from == null ||
    typeof spatial.resolveCorridorRelays !== "function"
  ) {
    return () => "unknown";
  }
  let origin: MinecraftBlockPosition = {
    x: Math.floor(from.x),
    y: Math.floor(from.y),
    z: Math.floor(from.z),
  };
  if (
    !Number.isFinite(origin.x) ||
    !Number.isFinite(origin.y) ||
    !Number.isFinite(origin.z)
  ) {
    return () => "unknown";
  }
  const resolveRelays = spatial.resolveCorridorRelays.bind(spatial);
  let originOnLattice = true;
  if (typeof spatial.queryNearestCorridor === "function") {
    if (options?.snapAnchorToCorridor === true) {
      const nearest = spatial.queryNearestCorridor({
        dim,
        target: origin,
        maxRadius: START_LATTICE_SNAP_RADIUS,
      });
      if (nearest !== null) {
        origin = {
          x: Math.floor(nearest.nearestPoint.x),
          y: Math.floor(nearest.nearestPoint.y),
          z: Math.floor(nearest.nearestPoint.z),
        };
      } else {
        originOnLattice = false;
      }
    } else {
      const nearest = spatial.queryNearestCorridor({
        dim,
        target: origin,
        reference: origin,
        maxRadius: START_LATTICE_SNAP_RADIUS,
      });
      originOnLattice = nearest !== null && nearest.connectedFromReference === true;
    }
  }

  return (entry: MinecraftBlockPosition): CorridorEntryConnectivity => {
    const target: MinecraftBlockPosition = {
      x: Math.floor(entry.x),
      y: Math.floor(entry.y),
      z: Math.floor(entry.z),
    };
    if (
      Math.hypot(
        target.x - origin.x,
        target.y - origin.y,
        target.z - origin.z
      ) <= IMMEDIATE_ENTRY_DISTANCE
    ) {
      return "yes";
    }
    if (!originOnLattice) return "unknown";
    const plan = resolveRelays({
      dim,
      from: origin,
      to: target,
      allowFluid: false,
    });
    if (plan === null) return "no";
    const last = plan.waypoints[plan.waypoints.length - 1];
    if (last === undefined) return "yes";
    const remaining = Math.hypot(
      last.x - target.x,
      last.y - target.y,
      last.z - target.z
    );
    return remaining <= RELAY_REACH_TOLERANCE ? "yes" : "no";
  };
}
