/**
 * Package-internal geometric visibility scanner.
 *
 * The scanner freezes the current eye pose and samples a bounded perspective
 * grid through the loaded world view. It records only what a ray actually read:
 * the first supported occluding surface, confirmed air along the way, and
 * unloaded/unknown cells as diagnostics. It never writes the game, never
 * advances time, and never treats an unread cell as air.
 *
 * The reader, clock and cooperative yield are injected so the geometry and
 * every hard budget can be verified without the SDK. The Host owns scheduling;
 * this module only answers one bounded scan request.
 */

import { partialFlowingLavaHeight } from "./blocks.ts";

export interface MinecraftVisibilityVec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface MinecraftVisibilityPose {
  readonly eye: MinecraftVisibilityVec3;
  /** Mineflayer yaw in radians. */
  readonly yaw: number;
  /** Mineflayer pitch in radians; positive looks up. */
  readonly pitch: number;
}

export interface MinecraftVisibilityBounds {
  readonly minY: number;
  readonly height: number;
}

export interface MinecraftVisibilityScope {
  readonly ownerId: string;
  readonly worldIdentity: string;
  readonly worldGeneration: string;
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
}

export type MinecraftVisibilityShape = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
];

export type MinecraftVisibilityBlockSample =
  | {
      readonly status: "observed";
      readonly name: string;
      readonly stateId: number | null;
      /** `null` means the property set is not readable; the state is partial. */
      readonly properties: Readonly<Record<string, string>> | null;
      /** `null` means the collision shape model is unavailable. */
      readonly shapes: readonly MinecraftVisibilityShape[] | null;
      /** Optional observed biome name on the already-loaded block; never scanned separately. */
      readonly biome?: string | null;
      readonly observedAt: number;
    }
  | { readonly status: "not_loaded" }
  | { readonly status: "unknown"; readonly diagnostic?: string };

export interface MinecraftVisibilityLimits {
  readonly horizontalFovDegrees: number;
  readonly verticalFovDegrees: number;
  readonly maxDistance: number;
  /** Maximum distance along a ray at which traversed air cells are recorded for spatial navigation. */
  readonly maxAirDistance?: number;
  readonly gridColumns: number;
  readonly gridRows: number;
  readonly maxPlannedRays: number;
  readonly maxDdaSteps: number;
  readonly maxSurfaceEvidence: number;
  readonly maxAirCandidates: number;
  readonly maxGaps: number;
  readonly maxDiagnostics: number;
  readonly sliceBudgetMs: number;
  readonly softDeadlineMs: number;
}

export const DEFAULT_VISIBILITY_LIMITS: MinecraftVisibilityLimits = Object.freeze({
  horizontalFovDegrees: 105,
  verticalFovDegrees: 68,
  maxDistance: 56,
  maxAirDistance: 20,
  gridColumns: 48,
  gridRows: 24,
  maxPlannedRays: 1152,
  maxDdaSteps: 140_000,
  maxSurfaceEvidence: 1536,
  maxAirCandidates: 512,
  maxGaps: 128,
  maxDiagnostics: 128,
  sliceBudgetMs: 6,
  softDeadlineMs: 100,
});

export interface MinecraftVisibilitySurface {
  readonly position: MinecraftVisibilityVec3;
  readonly name: string;
  readonly stateId: number | null;
  readonly properties: Readonly<Record<string, string>> | null;
  readonly stateComplete: boolean;
  readonly biome?: string | null;
  readonly observedAt: number;
  readonly distance: number;
}

export interface MinecraftVisibilityAirCandidate {
  readonly position: MinecraftVisibilityVec3;
  readonly observedAt: number;
}

export type MinecraftVisibilityGapReason = "unloaded" | "unknown";

export interface MinecraftVisibilityGap {
  readonly position: MinecraftVisibilityVec3;
  readonly reason: MinecraftVisibilityGapReason;
  readonly diagnostic?: string;
}

export type MinecraftVisibilityRayStop =
  | "surface"
  | "range"
  | "out_of_bounds"
  | "unloaded"
  | "unknown"
  | "unsupported_material"
  | "unknown_shape"
  | "step_budget";

export type MinecraftVisibilityRayStops = Readonly<
  Record<MinecraftVisibilityRayStop, number>
>;

export type MinecraftVisibilityScanStatus = "complete" | "partial" | "discarded";
export type MinecraftVisibilityDiscardReason = "cancelled" | "scope_changed";
export type MinecraftVisibilityPartialReason =
  | "soft_deadline"
  | "surface_budget"
  | "step_budget";

export interface MinecraftVisibilityStopDiagnostic {
  readonly position: MinecraftVisibilityVec3;
  readonly reason: "unsupported_material" | "unknown_shape";
  readonly detail: string;
}

export interface MinecraftVisibilityScanResult {
  readonly scope: MinecraftVisibilityScope;
  readonly pose: MinecraftVisibilityPose;
  readonly config: MinecraftVisibilityLimits;
  readonly status: MinecraftVisibilityScanStatus;
  readonly discardReason: MinecraftVisibilityDiscardReason | null;
  /** Why a `partial` scan stopped; `null` for complete/discarded scans. */
  readonly partialReason: MinecraftVisibilityPartialReason | null;
  readonly plannedRays: number;
  readonly completedRays: number;
  readonly ddaSteps: number;
  readonly blockReads: number;
  readonly cacheHits: number;
  readonly surfaces: readonly MinecraftVisibilitySurface[];
  readonly air: readonly MinecraftVisibilityAirCandidate[];
  readonly gaps: readonly MinecraftVisibilityGap[];
  readonly diagnostics: readonly MinecraftVisibilityStopDiagnostic[];
  readonly airOverflow: number;
  readonly gapOverflow: number;
  readonly diagnosticOverflow: number;
  readonly rayStops: MinecraftVisibilityRayStops;
  readonly slices: number;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly elapsedMs: number;
}

export interface MinecraftVisibilityScanInput {
  readonly pose: MinecraftVisibilityPose;
  readonly bounds: MinecraftVisibilityBounds;
  readonly scope: MinecraftVisibilityScope;
  readonly config: MinecraftVisibilityLimits;
  readonly readBlock: (
    position: MinecraftVisibilityVec3
  ) => MinecraftVisibilityBlockSample;
  readonly now: () => number;
  readonly yieldControl: () => Promise<void>;
  readonly isScopeCurrent: () => boolean;
  readonly signal?: AbortSignal;
}

export const AIR_NAMES: ReadonlySet<string> = new Set(["air", "cave_air", "void_air"]);
/**
 * Explicit visual see-through allowlist. The first version only approves plain
 * glass; every other material is decided by its 1.20.1 collision shape.
 */
export const SEE_THROUGH_NAMES: ReadonlySet<string> = new Set(["glass"]);
/**
 * Fluids have empty collision shapes in 1.20.1, yet visually terminate line of
 * sight. Recording them as opaque surface hits lets vision map shorelines and
 * lava pools while strictly preventing x-ray reads behind water or lava.
 */
export const OPAQUE_FLUID_SURFACE_NAMES: ReadonlySet<string> = new Set(["water", "lava"]);
/**
 * Remaining empty-shape materials that visually obscure behind them and are
 * conservatively stopped without emitting surface evidence.
 */
export const UNVERIFIED_EMPTY_SHAPE_NAMES: ReadonlySet<string> = new Set(["powder_snow"]);

const EPSILON = 1e-9;
const AXIS_EPSILON = 1e-12;

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

function normalizeName(name: string): string {
  return name.startsWith("minecraft:") ? name.slice("minecraft:".length) : name;
}

export function visibilityViewDirection(
  yaw: number,
  pitch: number
): MinecraftVisibilityVec3 {
  const cosPitch = Math.cos(pitch);
  return {
    x: -Math.sin(yaw) * cosPitch,
    y: Math.sin(pitch),
    z: -Math.cos(yaw) * cosPitch,
  };
}

export interface MinecraftVisibilityCameraBasis {
  readonly forward: MinecraftVisibilityVec3;
  readonly right: MinecraftVisibilityVec3;
  readonly up: MinecraftVisibilityVec3;
}

export function visibilityCameraBasis(
  pose: MinecraftVisibilityPose
): MinecraftVisibilityCameraBasis {
  const forward = visibilityViewDirection(pose.yaw, pose.pitch);
  const right = {
    x: Math.cos(pose.yaw),
    y: 0,
    z: -Math.sin(pose.yaw),
  };
  const up = {
    x: right.y * forward.z - right.z * forward.y,
    y: right.z * forward.x - right.x * forward.z,
    z: right.x * forward.y - right.y * forward.x,
  };
  return { forward, right, up };
}

export interface MinecraftVisibilityViewOffset {
  readonly distance: number;
  readonly horizontalRadians: number;
  readonly verticalRadians: number;
  readonly direction: MinecraftVisibilityVec3;
}

/** Camera-relative offset of a world point from the frozen eye. */
export function visibilityViewOffset(
  eye: MinecraftVisibilityVec3,
  point: MinecraftVisibilityVec3,
  basis: MinecraftVisibilityCameraBasis
): MinecraftVisibilityViewOffset | null {
  const dx = point.x - eye.x;
  const dy = point.y - eye.y;
  const dz = point.z - eye.z;
  const distance = Math.hypot(dx, dy, dz);
  if (!Number.isFinite(distance) || distance === 0) return null;
  const direction = { x: dx / distance, y: dy / distance, z: dz / distance };
  const forward =
    direction.x * basis.forward.x +
    direction.y * basis.forward.y +
    direction.z * basis.forward.z;
  const right =
    direction.x * basis.right.x +
    direction.y * basis.right.y +
    direction.z * basis.right.z;
  const up =
    direction.x * basis.up.x +
    direction.y * basis.up.y +
    direction.z * basis.up.z;
  return {
    distance,
    horizontalRadians: Math.atan2(right, forward),
    verticalRadians: Math.asin(Math.max(-1, Math.min(1, up))),
    direction,
  };
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function requireNumber(
  value: unknown,
  field: string,
  options: { readonly min: number; readonly max: number; readonly integer?: boolean }
): number {
  if (!finite(value)) {
    throw new TypeError(`visibility.${field} must be a finite number`);
  }
  if (options.integer === true && !Number.isSafeInteger(value)) {
    throw new TypeError(`visibility.${field} must be a safe integer`);
  }
  if (value < options.min || value > options.max) {
    throw new TypeError(
      `visibility.${field} must be between ${options.min} and ${options.max}`
    );
  }
  return value;
}

/**
 * Validates and freezes one scan configuration. The ray product is an explicit
 * planned count, so a grid larger than the hard cap is rejected rather than
 * silently sampled.
 */
export function resolveVisibilityLimits(
  overrides: Partial<MinecraftVisibilityLimits> = {}
): MinecraftVisibilityLimits {
  const value = { ...DEFAULT_VISIBILITY_LIMITS, ...overrides };
  const horizontalFovDegrees = requireNumber(value.horizontalFovDegrees, "horizontalFovDegrees", {
    min: Number.EPSILON,
    max: 180,
  });
  const verticalFovDegrees = requireNumber(value.verticalFovDegrees, "verticalFovDegrees", {
    min: Number.EPSILON,
    max: 180,
  });
  if (horizontalFovDegrees >= 180 || verticalFovDegrees >= 180) {
    throw new TypeError("visibility FOV must be less than 180 degrees");
  }
  const maxDistance = requireNumber(value.maxDistance, "maxDistance", {
    min: Number.EPSILON,
    max: 192,
  });
  const maxAirDistance =
    overrides.maxAirDistance === undefined
      ? Math.min(DEFAULT_VISIBILITY_LIMITS.maxAirDistance ?? maxDistance, maxDistance)
      : requireNumber(overrides.maxAirDistance, "maxAirDistance", {
          min: 0,
          max: maxDistance,
        });
  const gridColumns = requireNumber(value.gridColumns, "gridColumns", {
    min: 1,
    max: 1024,
    integer: true,
  });
  const gridRows = requireNumber(value.gridRows, "gridRows", {
    min: 1,
    max: 1024,
    integer: true,
  });
  const maxPlannedRays = requireNumber(value.maxPlannedRays, "maxPlannedRays", {
    min: 1,
    max: 4096,
    integer: true,
  });
  if (gridColumns * gridRows > maxPlannedRays) {
    throw new TypeError(
      "visibility gridColumns * gridRows must not exceed maxPlannedRays"
    );
  }
  const maxDdaSteps = requireNumber(value.maxDdaSteps, "maxDdaSteps", {
    min: 1,
    max: 1_000_000,
    integer: true,
  });
  const maxSurfaceEvidence = requireNumber(value.maxSurfaceEvidence, "maxSurfaceEvidence", {
    min: 1,
    max: 4096,
    integer: true,
  });
  const maxAirCandidates = requireNumber(value.maxAirCandidates, "maxAirCandidates", {
    min: 0,
    max: 4096,
    integer: true,
  });
  const maxGaps = requireNumber(value.maxGaps, "maxGaps", {
    min: 0,
    max: 4096,
    integer: true,
  });
  const maxDiagnostics = requireNumber(value.maxDiagnostics, "maxDiagnostics", {
    min: 0,
    max: 4096,
    integer: true,
  });
  const sliceBudgetMs = requireNumber(value.sliceBudgetMs, "sliceBudgetMs", {
    min: 0,
    max: 1000,
  });
  const softDeadlineMs = requireNumber(value.softDeadlineMs, "softDeadlineMs", {
    min: Number.EPSILON,
    max: 60_000,
  });
  return Object.freeze({
    horizontalFovDegrees,
    verticalFovDegrees,
    maxDistance,
    maxAirDistance,
    gridColumns,
    gridRows,
    maxPlannedRays,
    maxDdaSteps,
    maxSurfaceEvidence,
    maxAirCandidates,
    maxGaps,
    maxDiagnostics,
    sliceBudgetMs,
    softDeadlineMs,
  });
}

export function planVisibilityDirections(
  pose: MinecraftVisibilityPose,
  config: MinecraftVisibilityLimits
): readonly MinecraftVisibilityVec3[] {
  const forward = visibilityViewDirection(pose.yaw, pose.pitch);
  // The viewer's right vector is independent of pitch; north (-z) faces +x.
  const right = {
    x: Math.cos(pose.yaw),
    y: 0,
    z: -Math.sin(pose.yaw),
  };
  const up = {
    x: right.y * forward.z - right.z * forward.y,
    y: right.z * forward.x - right.x * forward.z,
    z: right.x * forward.y - right.y * forward.x,
  };
  const tanHalfH = Math.tan((config.horizontalFovDegrees * Math.PI) / 360);
  const tanHalfV = Math.tan((config.verticalFovDegrees * Math.PI) / 360);
  const directions: MinecraftVisibilityVec3[] = [];
  for (let row = 0; row < config.gridRows; row += 1) {
    const ay = -tanHalfV + ((row + 0.5) * (2 * tanHalfV)) / config.gridRows;
    for (let column = 0; column < config.gridColumns; column += 1) {
      const ax = -tanHalfH + ((column + 0.5) * (2 * tanHalfH)) / config.gridColumns;
      const x = forward.x + right.x * ax + up.x * ay;
      const y = forward.y + right.y * ax + up.y * ay;
      const z = forward.z + right.z * ax + up.z * ay;
      const length = Math.hypot(x, y, z);
      directions.push({ x: x / length, y: y / length, z: z / length });
    }
  }
  return directions;
}

function positionKey(position: MinecraftVisibilityVec3): string {
  return `${position.x},${position.y},${position.z}`;
}

function readSample(
  position: MinecraftVisibilityVec3,
  readBlock: MinecraftScanInputReader,
  cache: Map<string, MinecraftVisibilityBlockSample>,
  counters: { blockReads: number; cacheHits: number }
): MinecraftVisibilityBlockSample {
  const key = positionKey(position);
  const cached = cache.get(key);
  if (cached !== undefined) {
    counters.cacheHits += 1;
    return cached;
  }
  counters.blockReads += 1;
  const sample = readBlock(position);
  cache.set(key, sample);
  return sample;
}

type MinecraftScanInputReader = (
  position: MinecraftVisibilityVec3
) => MinecraftVisibilityBlockSample;

export function intersectVisibilityShapes(
  origin: MinecraftVisibilityVec3,
  direction: MinecraftVisibilityVec3,
  voxel: MinecraftVisibilityVec3,
  shapes: readonly MinecraftVisibilityShape[],
  entryDistance: number,
  exitDistance: number
): number | null {
  let nearest: number | null = null;
  for (const shape of shapes) {
    const min = [voxel.x + shape[0], voxel.y + shape[1], voxel.z + shape[2]];
    const max = [voxel.x + shape[3], voxel.y + shape[4], voxel.z + shape[5]];
    const o = [origin.x, origin.y, origin.z];
    const d = [direction.x, direction.y, direction.z];
    let tMin = entryDistance;
    let tMax = exitDistance;
    let miss = false;
    for (let axis = 0; axis < 3; axis += 1) {
      if (Math.abs(d[axis]!) < AXIS_EPSILON) {
        if (o[axis]! < min[axis]! || o[axis]! > max[axis]!) {
          miss = true;
          break;
        }
        continue;
      }
      const a = (min[axis]! - o[axis]!) / d[axis]!;
      const b = (max[axis]! - o[axis]!) / d[axis]!;
      const lower = Math.min(a, b);
      const upper = Math.max(a, b);
      tMin = Math.max(tMin, lower);
      tMax = Math.min(tMax, upper);
      if (tMin > tMax) {
        miss = true;
        break;
      }
    }
    if (miss) continue;
    if (nearest === null || tMin < nearest) nearest = tMin;
  }
  return nearest;
}

interface RayOutcome {
  readonly stop: MinecraftVisibilityRayStop;
  readonly exhausted: boolean;
  readonly surface: MinecraftVisibilitySurface | null;
  readonly air: readonly MinecraftVisibilityAirCandidate[];
  readonly gap: MinecraftVisibilityGap | null;
  readonly diagnostics: readonly MinecraftVisibilityStopDiagnostic[];
  readonly reachedDistance: number;
}

interface StepCounter {
  total: number;
}

/**
 * The cell containing the origin. A point exactly on a voxel face belongs to
 * the higher cell; when the ray travels in the negative direction it must
 * start in the lower cell instead, or the face cell behind the ray would be
 * read first.
 */
export function startVisibilityVoxel(
  origin: MinecraftVisibilityVec3,
  direction: MinecraftVisibilityVec3
): MinecraftVisibilityVec3 {
  const axis = (value: number, delta: number): number => {
    const floor = Math.floor(value);
    return Number.isInteger(value) && delta < 0 ? floor - 1 : floor;
  };
  return {
    x: axis(origin.x, direction.x),
    y: axis(origin.y, direction.y),
    z: axis(origin.z, direction.z),
  };
}

function traceRay(
  origin: MinecraftVisibilityVec3,
  direction: MinecraftVisibilityVec3,
  bounds: MinecraftVisibilityBounds,
  config: MinecraftVisibilityLimits,
  readBlock: MinecraftScanInputReader,
  cache: Map<string, MinecraftVisibilityBlockSample>,
  counters: { blockReads: number; cacheHits: number },
  steps: StepCounter
): RayOutcome {
  const air: MinecraftVisibilityAirCandidate[] = [];
  const diagnostics: MinecraftVisibilityStopDiagnostic[] = [];
  const empty = (stop: MinecraftVisibilityRayStop, reachedDistance: number): RayOutcome => ({
    stop,
    exhausted: false,
    surface: null,
    air,
    gap: null,
    diagnostics,
    reachedDistance,
  });

  let voxel = startVisibilityVoxel(origin, direction);
  const step = {
    x: direction.x > 0 ? 1 : direction.x < 0 ? -1 : 0,
    y: direction.y > 0 ? 1 : direction.y < 0 ? -1 : 0,
    z: direction.z > 0 ? 1 : direction.z < 0 ? -1 : 0,
  };
  const tDelta = {
    x: step.x === 0 ? Infinity : Math.abs(1 / direction.x),
    y: step.y === 0 ? Infinity : Math.abs(1 / direction.y),
    z: step.z === 0 ? Infinity : Math.abs(1 / direction.z),
  };
  const tMax = {
    x:
      step.x === 0
        ? Infinity
        : step.x > 0
          ? (voxel.x + 1 - origin.x) / direction.x
          : (voxel.x - origin.x) / direction.x,
    y:
      step.y === 0
        ? Infinity
        : step.y > 0
          ? (voxel.y + 1 - origin.y) / direction.y
          : (voxel.y - origin.y) / direction.y,
    z:
      step.z === 0
        ? Infinity
        : step.z > 0
          ? (voxel.z + 1 - origin.z) / direction.z
          : (voxel.z - origin.z) / direction.z,
  };
  let entry = 0;

  for (;;) {
    if (steps.total >= config.maxDdaSteps) {
      return {
        stop: "step_budget",
        exhausted: true,
        surface: null,
        air,
        gap: null,
        diagnostics,
        reachedDistance: entry,
      };
    }
    const maxY = bounds.minY + bounds.height;
    if (voxel.y < bounds.minY || voxel.y >= maxY) return empty("out_of_bounds", entry);
    steps.total += 1;

    const sample = readSample(voxel, readBlock, cache, counters);
    const next = Math.min(tMax.x, tMax.y, tMax.z);

    if (sample.status === "not_loaded") {
      return {
        stop: "unloaded",
        exhausted: false,
        surface: null,
        air,
        diagnostics,
        gap: {
          position: { ...voxel },
          reason: "unloaded",
        },
        reachedDistance: entry,
      };
    }
    if (sample.status === "unknown") {
      return {
        stop: "unknown",
        exhausted: false,
        surface: null,
        air,
        diagnostics,
        gap: {
          position: { ...voxel },
          reason: "unknown",
          ...(sample.diagnostic === undefined
            ? {}
            : { diagnostic: sample.diagnostic }),
        },
        reachedDistance: entry,
      };
    }

    const name = normalizeName(sample.name);
    const maxAirDistance = config.maxAirDistance ?? config.maxDistance;
    if (AIR_NAMES.has(name)) {
      if (entry <= maxAirDistance) {
        air.push({ position: { ...voxel }, observedAt: sample.observedAt });
      }
    } else if (SEE_THROUGH_NAMES.has(name)) {
      // Approved see-through material: the ray continues without evidence.
    } else if (OPAQUE_FLUID_SURFACE_NAMES.has(name)) {
      // Zero-x-ray fluid boundary: source/falling/unknown-level fluids, water,
      // and any lava capped by lava or an unreadable cell at y+1 stop immediately
      // as full cubes; uncapped horizontal flowing lava (level 1..7) stops any
      // ray hitting [0, (8 - level) / 9] while letting rays through the empty
      // upper air gap observe recessed springs.
      let partialHeight = partialFlowingLavaHeight(name, sample.properties);
      if (partialHeight !== null && voxel.y + 1 < maxY) {
        const above = readSample(
          { x: voxel.x, y: voxel.y + 1, z: voxel.z },
          readBlock,
          cache,
          counters
        );
        if (above.status !== "observed") {
          partialHeight = null;
        } else {
          partialHeight = partialFlowingLavaHeight(
            name,
            sample.properties,
            normalizeName(above.name)
          );
        }
      }
      let hitDistance: number | null = entry;
      if (partialHeight !== null) {
        const exit = Math.min(next, config.maxDistance);
        hitDistance = intersectVisibilityShapes(
          origin,
          direction,
          voxel,
          [[0, 0, 0, 1, partialHeight, 1]],
          entry,
          exit
        );
      }
      if (hitDistance !== null) {
        return {
          stop: "surface",
          exhausted: false,
          air,
          gap: null,
          diagnostics,
          surface: {
            position: { ...voxel },
            name,
            stateId: sample.stateId,
            properties: sample.properties,
            stateComplete: sample.properties !== null,
            ...(sample.biome === undefined ? {} : { biome: sample.biome }),
            observedAt: sample.observedAt,
            distance: hitDistance,
          },
          reachedDistance: hitDistance,
        };
      }
    } else if (UNVERIFIED_EMPTY_SHAPE_NAMES.has(name)) {
      diagnostics.push({
        position: { ...voxel },
        reason: "unsupported_material",
        detail: name,
      });
      return empty("unsupported_material", entry);
    } else if (sample.shapes === null) {
      diagnostics.push({
        position: { ...voxel },
        reason: "unknown_shape",
        detail: `no collision shape model for ${name}`,
      });
      return empty("unknown_shape", entry);
    } else if (sample.shapes.length > 0) {
      const exit = Math.min(next, config.maxDistance);
      const hit = intersectVisibilityShapes(origin, direction, voxel, sample.shapes, entry, exit);
      if (hit !== null) {
        return {
          stop: "surface",
          exhausted: false,
          air,
          gap: null,
          diagnostics,
          surface: {
            position: { ...voxel },
            name,
            stateId: sample.stateId,
            properties: sample.properties,
            stateComplete: sample.properties !== null,
            ...(sample.biome === undefined ? {} : { biome: sample.biome }),
            observedAt: sample.observedAt,
            distance: hit,
          },
          reachedDistance: hit,
        };
      }
    }
    // Empty shape arrays are non-occluding (torch, grass) and continue.

    if (next > config.maxDistance) return empty("range", config.maxDistance);
    if (Math.abs(tMax.x - next) <= EPSILON) {
      voxel = { ...voxel, x: voxel.x + step.x };
      tMax.x += tDelta.x;
    }
    if (Math.abs(tMax.y - next) <= EPSILON) {
      voxel = { ...voxel, y: voxel.y + step.y };
      tMax.y += tDelta.y;
    }
    if (Math.abs(tMax.z - next) <= EPSILON) {
      voxel = { ...voxel, z: voxel.z + step.z };
      tMax.z += tDelta.z;
    }
    entry = next;
  }
}

function emptyStops(): Record<MinecraftVisibilityRayStop, number> {
  return {
    surface: 0,
    range: 0,
    out_of_bounds: 0,
    unloaded: 0,
    unknown: 0,
    unsupported_material: 0,
    unknown_shape: 0,
    step_budget: 0,
  };
}

export async function scanMinecraftVisibility(
  input: MinecraftVisibilityScanInput
): Promise<MinecraftVisibilityScanResult> {
  const { signal } = input;
  // Freeze the request so caller mutation during a yield cannot move the eye,
  // change the view, alter the reported scope or change a budget mid-scan.
  const config: MinecraftVisibilityLimits = Object.freeze({ ...input.config });
  const pose: MinecraftVisibilityPose = Object.freeze({
    eye: Object.freeze({ ...input.pose.eye }),
    yaw: input.pose.yaw,
    pitch: input.pose.pitch,
  });
  const bounds: MinecraftVisibilityBounds = Object.freeze({
    minY: input.bounds.minY,
    height: input.bounds.height,
  });
  const scope: MinecraftVisibilityScope = Object.freeze({ ...input.scope });
  const startedAt = input.now();
  let sliceStartedAt = startedAt;
  let slices = 1;
  const directions = planVisibilityDirections(pose, config);
  const plannedRays = directions.length;
  const cache = new Map<string, MinecraftVisibilityBlockSample>();
  const surfaces = new Map<
    string,
    MinecraftVisibilitySurface & { readonly order: number }
  >();
  const air = new Map<string, MinecraftVisibilityAirCandidate>();
  const gaps = new Map<string, MinecraftVisibilityGap>();
  const diagnostics = new Map<string, MinecraftVisibilityStopDiagnostic>();
  const counters = { blockReads: 0, cacheHits: 0 };
  const steps: StepCounter = { total: 0 };
  const rayStops = emptyStops();
  let airOverflow = 0;
  let gapOverflow = 0;
  let diagnosticOverflow = 0;
  let completedRays = 0;
  let partialReason: MinecraftVisibilityPartialReason | null = null;
  let discardReason: MinecraftVisibilityDiscardReason | null = null;

  for (let index = 0; index < directions.length; index += 1) {
    if (isAborted(signal)) {
      discardReason = "cancelled";
      break;
    }
    if (!input.isScopeCurrent()) {
      discardReason = "scope_changed";
      break;
    }
    const at = input.now();
    if (at - startedAt >= config.softDeadlineMs) {
      partialReason = "soft_deadline";
      break;
    }
    if (surfaces.size >= config.maxSurfaceEvidence) {
      partialReason = "surface_budget";
      break;
    }
    if (at - sliceStartedAt >= config.sliceBudgetMs) {
      await input.yieldControl();
      slices += 1;
      cache.clear();
      sliceStartedAt = input.now();
      if (isAborted(signal)) {
        discardReason = "cancelled";
        break;
      }
      if (!input.isScopeCurrent()) {
        discardReason = "scope_changed";
        break;
      }
      if (input.now() - startedAt >= config.softDeadlineMs) {
        partialReason = "soft_deadline";
        break;
      }
    }

    const outcome = traceRay(
      pose.eye,
      directions[index]!,
      bounds,
      config,
      input.readBlock,
      cache,
      counters,
      steps
    );
    if (outcome.exhausted) {
      // A ray cut off by the global step budget publishes no partial evidence.
      rayStops.step_budget += 1;
      partialReason = "step_budget";
      break;
    }
    rayStops[outcome.stop] += 1;
    completedRays += 1;
    if (outcome.surface !== null) {
      const key = positionKey(outcome.surface.position);
      const existing = surfaces.get(key);
      if (existing === undefined) {
        surfaces.set(key, { ...outcome.surface, order: index });
      } else if (
        outcome.surface.observedAt > existing.observedAt ||
        (outcome.surface.observedAt === existing.observedAt &&
          outcome.surface.distance < existing.distance)
      ) {
        surfaces.set(key, { ...outcome.surface, order: index });
      }
    }
    for (const candidate of outcome.air) {
      const key = positionKey(candidate.position);
      const existing = air.get(key);
      if (existing !== undefined) {
        if (candidate.observedAt > existing.observedAt) air.set(key, candidate);
        continue;
      }
      if (air.size >= config.maxAirCandidates) {
        airOverflow += 1;
        continue;
      }
      air.set(key, candidate);
    }
    if (outcome.gap !== null) {
      const key = positionKey(outcome.gap.position);
      if (!gaps.has(key)) {
        if (gaps.size >= config.maxGaps) {
          gapOverflow += 1;
        } else {
          gaps.set(key, outcome.gap);
        }
      }
    }
    for (const diagnostic of outcome.diagnostics) {
      const key = `${diagnostic.reason}:${positionKey(diagnostic.position)}`;
      if (diagnostics.has(key)) continue;
      if (diagnostics.size >= config.maxDiagnostics) {
        diagnosticOverflow += 1;
        continue;
      }
      diagnostics.set(key, diagnostic);
    }
  }

  const discarded = discardReason !== null;
  const finishedAt = input.now();
  const status: MinecraftVisibilityScanStatus = discarded
    ? "discarded"
    : partialReason !== null
      ? "partial"
      : "complete";
  const surfaceList = discarded
    ? []
    : [...surfaces.values()]
        .sort((left, right) => left.order - right.order)
        .map(({ order: _order, ...surface }) => Object.freeze(surface));
  return Object.freeze({
    scope,
    pose,
    config,
    status,
    discardReason,
    partialReason: discarded ? null : partialReason,
    plannedRays,
    completedRays,
    ddaSteps: steps.total,
    blockReads: counters.blockReads,
    cacheHits: counters.cacheHits,
    surfaces: Object.freeze(surfaceList),
    air: Object.freeze(discarded ? [] : [...air.values()]),
    gaps: Object.freeze(discarded ? [] : [...gaps.values()]),
    diagnostics: Object.freeze(discarded ? [] : [...diagnostics.values()]),
    airOverflow: discarded ? 0 : airOverflow,
    gapOverflow: discarded ? 0 : gapOverflow,
    diagnosticOverflow: discarded ? 0 : diagnosticOverflow,
    rayStops: Object.freeze({ ...rayStops }),
    slices,
    startedAt,
    finishedAt,
    elapsedMs: finishedAt - startedAt,
  });
}

export type MinecraftVisibilityRayCastStatus =
  | "clear"
  | "blocked"
  | "unknown"
  | "out_of_bounds"
  | "budget";

export interface MinecraftVisibilityRayCastRequest {
  readonly pose: MinecraftVisibilityPose;
  readonly bounds: MinecraftVisibilityBounds;
  /** Direction from the eye; normalized inside the cast. */
  readonly direction: MinecraftVisibilityVec3;
  readonly maxDistance: number;
  readonly maxSteps: number;
  readonly readBlock: (
    position: MinecraftVisibilityVec3
  ) => MinecraftVisibilityBlockSample;
}

export interface MinecraftVisibilityRayCastResult {
  readonly status: MinecraftVisibilityRayCastStatus;
  readonly distance: number | null;
  readonly ddaSteps: number;
  readonly blockReads: number;
  readonly surface: MinecraftVisibilitySurface | null;
}

/**
 * One shared geometry cast for callers that need a single LOS ray (entity
 * verification). It uses the same DDA, dimension bounds and state-shape rules
 * as the full scanner; unknown/unverified occlusion is reported as `unknown`,
 * never as clear.
 */
export function castVisibilityRay(
  request: MinecraftVisibilityRayCastRequest
): MinecraftVisibilityRayCastResult {
  const length = Math.hypot(
    request.direction.x,
    request.direction.y,
    request.direction.z
  );
  if (!Number.isFinite(length) || length === 0) {
    throw new TypeError("visibility ray direction must be a finite non-zero vector");
  }
  const config = resolveVisibilityLimits({
    maxDistance: request.maxDistance,
    maxDdaSteps: request.maxSteps,
    gridColumns: 1,
    gridRows: 1,
    maxPlannedRays: 1,
  });
  const direction = {
    x: request.direction.x / length,
    y: request.direction.y / length,
    z: request.direction.z / length,
  };
  const cache = new Map<string, MinecraftVisibilityBlockSample>();
  const counters = { blockReads: 0, cacheHits: 0 };
  const steps: StepCounter = { total: 0 };
  const outcome = traceRay(
    request.pose.eye,
    direction,
    request.bounds,
    config,
    request.readBlock,
    cache,
    counters,
    steps
  );
  const status: MinecraftVisibilityRayCastStatus = outcome.exhausted
    ? "budget"
    : outcome.stop === "surface"
      ? "blocked"
      : outcome.stop === "range"
        ? "clear"
        : outcome.stop === "out_of_bounds"
          ? "out_of_bounds"
          : "unknown";
  return Object.freeze({
    status,
    distance: outcome.surface?.distance ?? null,
    ddaSteps: steps.total,
    blockReads: counters.blockReads,
    surface: outcome.surface,
  });
}

export interface MinecraftSharedRayCastOutcome {
  readonly stop: MinecraftVisibilityRayStop;
  readonly exhausted: boolean;
  readonly surface: MinecraftVisibilitySurface | null;
  readonly gap: MinecraftVisibilityGap | null;
  readonly reachedDistance: number;
}

export interface MinecraftSharedVisibilityRayCaster {
  cast(
    origin: MinecraftVisibilityVec3,
    direction: MinecraftVisibilityVec3
  ): MinecraftSharedRayCastOutcome;
  readStats(): {
    readonly ddaSteps: number;
    readonly blockReads: number;
    readonly cacheHits: number;
  };
}

/**
 * Package-internal cached DDA ray caster sharing a single voxel sample cache
 * and step counter across a multi-ray pass (e.g. 360-degree horizon scans)
 * without emitting air candidates. Enforces the exact same zero-x-ray rules
 * as `scanMinecraftVisibility`.
 */
export function createSharedVisibilityRayCaster(input: {
  readonly bounds: MinecraftVisibilityBounds;
  readonly maxDistance: number;
  readonly maxDdaSteps: number;
  readonly readBlock: (
    position: MinecraftVisibilityVec3
  ) => MinecraftVisibilityBlockSample;
}): MinecraftSharedVisibilityRayCaster {
  const config = resolveVisibilityLimits({
    maxDistance: input.maxDistance,
    maxAirDistance: 0,
    maxDdaSteps: input.maxDdaSteps,
    gridColumns: 1,
    gridRows: 1,
    maxPlannedRays: 1,
  });
  const cache = new Map<string, MinecraftVisibilityBlockSample>();
  const counters = { blockReads: 0, cacheHits: 0 };
  const steps: StepCounter = { total: 0 };
  return {
    cast(origin, direction) {
      const outcome = traceRay(
        origin,
        direction,
        input.bounds,
        config,
        input.readBlock,
        cache,
        counters,
        steps
      );
      return {
        stop: outcome.stop,
        exhausted: outcome.exhausted,
        surface: outcome.surface,
        gap: outcome.gap,
        reachedDistance: outcome.reachedDistance,
      };
    },
    readStats() {
      return {
        ddaSteps: steps.total,
        blockReads: counters.blockReads,
        cacheHits: counters.cacheHits,
      };
    },
  };
}
