/**
 * Package-internal asynchronous 360-degree far-sight horizon and landmark
 * scanner.
 *
 * Casts a sparse cylindrical ring of zero-x-ray DDA rays from the frozen eye
 * pose up to loaded chunk distance (default 160 blocks / 10 chunks) with
 * cooperative event-loop time slicing. It never reads through opaque blocks,
 * water, lava, or unloaded chunks, never writes bulk terrain into SQLite, and
 * emits only objective octant landform facts plus verified semantic landmark
 * surfaces for spatial memory indexing.
 */

import {
  isContainerAnchorBlock,
  isPlaceFixtureBlock,
  isResourceAnchorBlock,
  STATION_BLOCKS,
  STRUCTURAL_BULK_RESOURCE_BLOCKS,
} from "../spatial/semantics.ts";
import { compassLabelFromBearing } from "./sound.ts";
import {
  createSharedVisibilityRayCaster,
  visibilityViewDirection,
  type MinecraftSharedVisibilityRayCaster,
  type MinecraftVisibilityBlockSample,
  type MinecraftVisibilityBounds,
  type MinecraftVisibilityPose,
  type MinecraftVisibilityScope,
  type MinecraftVisibilitySurface,
  type MinecraftVisibilityVec3,
} from "./visibility.ts";

export type MinecraftHorizonOctantName =
  | "N"
  | "NE"
  | "E"
  | "SE"
  | "S"
  | "SW"
  | "W"
  | "NW";

const OCTANT_ORDER: readonly MinecraftHorizonOctantName[] = Object.freeze([
  "N",
  "NE",
  "E",
  "SE",
  "S",
  "SW",
  "W",
  "NW",
]);

export interface MinecraftHorizonScanConfig {
  readonly maxDistance: number;
  readonly azimuthCount: number;
  readonly pitchAnglesDegrees: readonly number[];
  readonly maxDdaSteps: number;
  readonly minOpenHorizonDistance: number;
  readonly minLandmarkDistance: number;
  readonly maxLandmarks: number;
  readonly maxAnchorSurfaces: number;
  readonly sliceBudgetMs: number;
  readonly softDeadlineMs: number;
}

export const DEFAULT_HORIZON_SCAN_CONFIG: MinecraftHorizonScanConfig =
  Object.freeze({
    maxDistance: 160,
    azimuthCount: 72,
    pitchAnglesDegrees: Object.freeze([-28, -16, -8, -4, -2, 0, 4, 12]),
    maxDdaSteps: 96_000,
    minOpenHorizonDistance: 36,
    minLandmarkDistance: 24,
    maxLandmarks: 6,
    maxAnchorSurfaces: 64,
    sliceBudgetMs: 4,
    softDeadlineMs: 120,
  });

export interface MinecraftHorizonLandSample {
  readonly distance: number;
  readonly y: number;
  readonly biome: string | null;
}

export interface MinecraftHorizonOctantSummary {
  readonly octant: MinecraftHorizonOctantName;
  readonly maxVisibleDistance: number;
  readonly waterY: number | null;
  readonly nearestWaterDistance: number | null;
  readonly farthestWaterDistance: number | null;
  readonly shoreBeyondWater: MinecraftHorizonLandSample | null;
  readonly farthestLand: MinecraftHorizonLandSample | null;
  readonly unloadedAtHorizon: boolean;
  readonly unloadedDistance: number | null;
}

export interface MinecraftHorizonLandmark {
  readonly name: string;
  readonly position: MinecraftVisibilityVec3;
  readonly distance: number;
  readonly octant: MinecraftHorizonOctantName;
  readonly observedAt: number;
}

export type MinecraftHorizonScanStatus = "complete" | "partial" | "discarded";
export type MinecraftHorizonDiscardReason = "cancelled" | "scope_changed";
export type MinecraftHorizonPartialReason = "soft_deadline" | "step_budget";

export interface MinecraftHorizonScanResult {
  readonly scope: MinecraftVisibilityScope;
  readonly pose: MinecraftVisibilityPose;
  readonly config: MinecraftHorizonScanConfig;
  readonly status: MinecraftHorizonScanStatus;
  readonly discardReason: MinecraftHorizonDiscardReason | null;
  readonly partialReason: MinecraftHorizonPartialReason | null;
  readonly plannedRays: number;
  readonly completedRays: number;
  readonly ddaSteps: number;
  readonly blockReads: number;
  readonly cacheHits: number;
  readonly maxVisibleDistance: number;
  readonly octants: readonly MinecraftHorizonOctantSummary[];
  readonly landmarks: readonly MinecraftHorizonLandmark[];
  /** DDA-verified semantic surfaces (resources/stations/containers/fixtures) to ingest into spatial memory without bulk terrain writes. */
  readonly anchorSurfaces: readonly MinecraftVisibilitySurface[];
  readonly slices: number;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly elapsedMs: number;
}

export interface MinecraftHorizonScanInput {
  readonly pose: MinecraftVisibilityPose;
  readonly bounds: MinecraftVisibilityBounds;
  readonly scope: MinecraftVisibilityScope;
  readonly config: MinecraftHorizonScanConfig;
  readonly readBlock?: (
    position: MinecraftVisibilityVec3
  ) => MinecraftVisibilityBlockSample;
  /** Optional pre-built shared ray caster (e.g. off-thread world mirror). */
  readonly caster?: MinecraftSharedVisibilityRayCaster;
  readonly now: () => number;
  readonly yieldControl: () => Promise<void>;
  readonly isScopeCurrent: () => boolean;
  readonly signal?: AbortSignal;
}

/**
 * Common bulk resource blocks that should still be indexed into spatial memory
 * when sighted, but are too ubiquitous on open terrain to occupy headline
 * `distant landmarks:` slots.
 */
const LOW_SALIENCE_HORIZON_LANDMARKS: ReadonlySet<string> = new Set([
  "gravel",
  "clay",
  "kelp",
  "kelp_plant",
  "sugar_cane",
  "bamboo",
  "cactus",
  "sweet_berry_bush",
  "brown_mushroom",
  "red_mushroom",
  "brown_mushroom_block",
  "red_mushroom_block",
  "pumpkin",
  "melon",
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "moss_block",
  "dripstone_block",
  "soul_sand",
  "soul_soil",
  "crimson_stem",
  "warped_stem",
  "stripped_crimson_stem",
  "stripped_warped_stem",
  "crimson_fungus",
  "warped_fungus",
  "nether_quartz_ore",
  "nether_gold_ore",
  "glowstone",
  "magma_block",
  "shroomlight",
]);

const HIGH_SALIENCE_HORIZON_BLOCKS: ReadonlySet<string> = new Set([
  "nether_brick_stairs",
  "spawner",
  "ancient_debris",
  "gilded_blackstone",
  "obsidian",
  "crying_obsidian",
  "nether_wart",
  "sea_lantern",
  "bone_block",
]);

function isLowSalienceHorizonLandmark(name: string): boolean {
  if (
    STRUCTURAL_BULK_RESOURCE_BLOCKS.has(name) ||
    HIGH_SALIENCE_HORIZON_BLOCKS.has(name)
  ) {
    return false;
  }
  return (
    LOW_SALIENCE_HORIZON_LANDMARKS.has(name) ||
    name.endsWith("_log") ||
    name.endsWith("_wood") ||
    name.endsWith("_hyphae") ||
    name.endsWith("_stairs") ||
    name.endsWith("_fence_gate")
  );
}

/**
 * Ranks semantic horizon hits so structural landmarks, stations, containers,
 * and rare deposits are never crowded out of bounded landmark/anchor caps by
 * ubiquitous cliffside bulk blocks.
 */
function horizonSalienceTier(name: string): 0 | 1 | 2 {
  if (
    STRUCTURAL_BULK_RESOURCE_BLOCKS.has(name) ||
    HIGH_SALIENCE_HORIZON_BLOCKS.has(name) ||
    STATION_BLOCKS.has(name) ||
    isContainerAnchorBlock(name) ||
    isPlaceFixtureBlock(name)
  ) {
    return 0;
  }
  return isLowSalienceHorizonLandmark(name) ? 2 : 1;
}

function isSemanticAnchorSurface(name: string, dim: string): boolean {
  return (
    isResourceAnchorBlock(name, dim) ||
    STATION_BLOCKS.has(name) ||
    isContainerAnchorBlock(name) ||
    isPlaceFixtureBlock(name)
  );
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

function requireFiniteInRange(
  value: unknown,
  field: string,
  min: number,
  max: number,
  integer = false
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`horizon.${field} must be a finite number`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new TypeError(`horizon.${field} must be an integer`);
  }
  if (value < min || value > max) {
    throw new TypeError(`horizon.${field} must be between ${min} and ${max}`);
  }
  return value;
}

export function resolveHorizonScanConfig(
  overrides: Partial<MinecraftHorizonScanConfig> = {}
): MinecraftHorizonScanConfig {
  const value = { ...DEFAULT_HORIZON_SCAN_CONFIG, ...overrides };
  const pitchAngles = value.pitchAnglesDegrees;
  if (!Array.isArray(pitchAngles) || pitchAngles.length < 1 || pitchAngles.length > 32) {
    throw new TypeError("horizon.pitchAnglesDegrees must contain between 1 and 32 angles");
  }
  const normalizedPitches = pitchAngles.map((angle, index) =>
    requireFiniteInRange(angle, `pitchAnglesDegrees[${index}]`, -85, 85)
  );
  return Object.freeze({
    maxDistance: requireFiniteInRange(value.maxDistance, "maxDistance", 16, 192),
    azimuthCount: requireFiniteInRange(value.azimuthCount, "azimuthCount", 8, 180, true),
    pitchAnglesDegrees: Object.freeze(normalizedPitches),
    maxDdaSteps: requireFiniteInRange(value.maxDdaSteps, "maxDdaSteps", 100, 1_000_000, true),
    minOpenHorizonDistance: requireFiniteInRange(
      value.minOpenHorizonDistance,
      "minOpenHorizonDistance",
      0,
      192
    ),
    minLandmarkDistance: requireFiniteInRange(
      value.minLandmarkDistance,
      "minLandmarkDistance",
      0,
      192
    ),
    maxLandmarks: requireFiniteInRange(value.maxLandmarks, "maxLandmarks", 0, 32, true),
    maxAnchorSurfaces: requireFiniteInRange(
      value.maxAnchorSurfaces,
      "maxAnchorSurfaces",
      0,
      256,
      true
    ),
    sliceBudgetMs: requireFiniteInRange(value.sliceBudgetMs, "sliceBudgetMs", 0, 500),
    softDeadlineMs: requireFiniteInRange(value.softDeadlineMs, "softDeadlineMs", 1, 10_000),
  });
}

interface MutableWaterBand {
  readonly y: number;
  readonly cells: Set<string>;
  nearestDistance: number;
  farthestDistance: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

interface MutableOctantStats {
  maxVisibleDistance: number;
  waterBands: Map<number, MutableWaterBand>;
  landHits: MinecraftHorizonLandSample[];
  unloadedAtHorizon: boolean;
  unloadedDistance: number | null;
}

function emptyOctantStats(): MutableOctantStats {
  return {
    maxVisibleDistance: 0,
    waterBands: new Map(),
    landHits: [],
    unloadedAtHorizon: false,
    unloadedDistance: null,
  };
}

function landmarkBucketKey(name: string, pos: MinecraftVisibilityVec3): string {
  return `${name}:${Math.floor(pos.x / 16)},${Math.floor(pos.y / 16)},${Math.floor(pos.z / 16)}`;
}

/**
 * Runs one bounded, cooperatively time-sliced 360-degree horizon and distant
 * landmark scan from `input.pose.eye`. Every reported hit is backed by a
 * zero-x-ray DDA ray through loaded voxels.
 */
export async function scanMinecraftHorizon(
  input: MinecraftHorizonScanInput
): Promise<MinecraftHorizonScanResult> {
  const { signal } = input;
  const config = Object.freeze({ ...input.config });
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
  let completedRays = 0;
  let partialReason: MinecraftHorizonPartialReason | null = null;
  let discardReason: MinecraftHorizonDiscardReason | null = null;

  const raySpecs: Array<{
    readonly octant: MinecraftHorizonOctantName;
    readonly direction: MinecraftVisibilityVec3;
  }> = [];
  for (let a = 0; a < config.azimuthCount; a += 1) {
    // Mineflayer yaw: 0 = south (+Z), PI/2 = west (-X), PI = north (-Z), -PI/2 = east (+X).
    const yaw = (a / config.azimuthCount) * Math.PI * 2 - Math.PI;
    const octant = (compassLabelFromBearing(yaw) ?? "N") as MinecraftHorizonOctantName;
    for (const pitchDeg of config.pitchAnglesDegrees) {
      const pitch = (pitchDeg * Math.PI) / 180;
      raySpecs.push({
        octant,
        direction: visibilityViewDirection(yaw, pitch),
      });
    }
  }
  const plannedRays = raySpecs.length;
  const caster =
    input.caster ??
    createSharedVisibilityRayCaster({
      bounds,
      maxDistance: config.maxDistance,
      maxDdaSteps: config.maxDdaSteps,
      readBlock:
        input.readBlock ??
        (() => ({ status: "unknown", diagnostic: "no horizon block reader" })),
    });

  const octantMap = new Map<MinecraftHorizonOctantName, MutableOctantStats>(
    OCTANT_ORDER.map((octant) => [octant, emptyOctantStats()])
  );
  const anchorByBucket = new Map<string, MinecraftVisibilitySurface>();
  const landmarkByBucket = new Map<string, MinecraftHorizonLandmark>();

  for (let index = 0; index < raySpecs.length; index += 1) {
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
    if (at - sliceStartedAt >= config.sliceBudgetMs) {
      await input.yieldControl();
      slices += 1;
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

    const spec = raySpecs[index]!;
    const outcome = caster.cast(pose.eye, spec.direction);
    if (outcome.exhausted) {
      partialReason = "step_budget";
      break;
    }
    completedRays += 1;

    const bucket = octantMap.get(spec.octant)!;
    if (outcome.reachedDistance > bucket.maxVisibleDistance) {
      bucket.maxVisibleDistance = outcome.reachedDistance;
    }
    if (outcome.stop === "unloaded" && outcome.reachedDistance >= 32) {
      bucket.unloadedAtHorizon = true;
      if (
        bucket.unloadedDistance === null ||
        outcome.reachedDistance > bucket.unloadedDistance
      ) {
        bucket.unloadedDistance = outcome.reachedDistance;
      }
    }

    const surface = outcome.surface;
    if (surface === null) continue;

    if (surface.name === "water") {
      const waterY = surface.position.y;
      let band = bucket.waterBands.get(waterY);
      if (band === undefined) {
        band = {
          y: waterY,
          cells: new Set(),
          nearestDistance: surface.distance,
          farthestDistance: surface.distance,
          minX: surface.position.x,
          maxX: surface.position.x,
          minZ: surface.position.z,
          maxZ: surface.position.z,
        };
        bucket.waterBands.set(waterY, band);
      } else {
        if (surface.distance < band.nearestDistance) {
          band.nearestDistance = surface.distance;
        }
        if (surface.distance > band.farthestDistance) {
          band.farthestDistance = surface.distance;
        }
        if (surface.position.x < band.minX) band.minX = surface.position.x;
        if (surface.position.x > band.maxX) band.maxX = surface.position.x;
        if (surface.position.z < band.minZ) band.minZ = surface.position.z;
        if (surface.position.z > band.maxZ) band.maxZ = surface.position.z;
      }
      band.cells.add(`${surface.position.x},${surface.position.z}`);
    } else if (surface.name !== "lava") {
      bucket.landHits.push({
        distance: surface.distance,
        y: surface.position.y,
        biome: surface.biome ?? null,
      });
    }

    if (isSemanticAnchorSurface(surface.name, scope.dimension)) {
      const key = landmarkBucketKey(surface.name, surface.position);
      const prevAnchor = anchorByBucket.get(key);
      if (prevAnchor === undefined || surface.distance < prevAnchor.distance) {
        anchorByBucket.set(key, surface);
      }
      if (
        surface.distance >= config.minLandmarkDistance &&
        !isLowSalienceHorizonLandmark(surface.name)
      ) {
        const prevLandmark = landmarkByBucket.get(key);
        if (prevLandmark === undefined || surface.distance < prevLandmark.distance) {
          landmarkByBucket.set(key, {
            name: surface.name,
            position: Object.freeze({ ...surface.position }),
            distance: surface.distance,
            octant: spec.octant,
            observedAt: surface.observedAt,
          });
        }
      }
    }
  }

  const discarded = discardReason !== null;
  const finishedAt = input.now();
  const stats = caster.readStats();
  let maxVisibleDistance = 0;
  const octants: MinecraftHorizonOctantSummary[] = discarded
    ? []
    : OCTANT_ORDER.map((octant) => {
        const raw = octantMap.get(octant)!;
        if (raw.maxVisibleDistance > maxVisibleDistance) {
          maxVisibleDistance = raw.maxVisibleDistance;
        }
        let bestWaterBand: {
          readonly band: MutableWaterBand;
          readonly horizontalExtent: number;
        } | null = null;
        for (const band of raw.waterBands.values()) {
          const horizontalExtent = Math.hypot(
            band.maxX - band.minX,
            band.maxZ - band.minZ
          );
          const radialSpan = band.farthestDistance - band.nearestDistance;
          // Require a multi-cell horizontal water span so 1x1/2x2 farm
          // irrigation puddles never fabricate a coastal `water->land` signal.
          const qualifies =
            (band.cells.size >= 3 && horizontalExtent >= 4) ||
            (config.azimuthCount < 32 && band.cells.size >= 2 && radialSpan >= 8);
          if (!qualifies) continue;
          if (
            bestWaterBand === null ||
            horizontalExtent > bestWaterBand.horizontalExtent ||
            (horizontalExtent === bestWaterBand.horizontalExtent &&
              (band.cells.size > bestWaterBand.band.cells.size ||
                (band.cells.size === bestWaterBand.band.cells.size &&
                  band.nearestDistance < bestWaterBand.band.nearestDistance)))
          ) {
            bestWaterBand = { band, horizontalExtent };
          }
        }
        const nearestWaterDistance = bestWaterBand?.band.nearestDistance ?? null;
        const farthestWaterDistance = bestWaterBand?.band.farthestDistance ?? null;
        const waterY = bestWaterBand?.band.y ?? null;

        let farthestLand: MinecraftHorizonLandSample | null = null;
        let shoreBeyondWater: MinecraftHorizonLandSample | null = null;
        for (const hit of raw.landHits) {
          if (farthestLand === null || hit.distance > farthestLand.distance) {
            farthestLand = hit;
          }
          if (
            nearestWaterDistance !== null &&
            hit.distance >= 16 &&
            hit.distance > nearestWaterDistance + 4 &&
            (waterY === null || hit.y >= waterY) &&
            (shoreBeyondWater === null || hit.distance < shoreBeyondWater.distance)
          ) {
            shoreBeyondWater = hit;
          }
        }
        return Object.freeze({
          octant,
          maxVisibleDistance: Math.round(raw.maxVisibleDistance),
          waterY,
          nearestWaterDistance:
            nearestWaterDistance === null
              ? null
              : Math.round(nearestWaterDistance),
          farthestWaterDistance:
            farthestWaterDistance === null
              ? null
              : Math.round(farthestWaterDistance),
          shoreBeyondWater:
            shoreBeyondWater === null
              ? null
              : Object.freeze({
                  distance: Math.round(shoreBeyondWater.distance),
                  y: shoreBeyondWater.y,
                  biome: shoreBeyondWater.biome,
                }),
          farthestLand:
            farthestLand === null
              ? null
              : Object.freeze({
                  distance: Math.round(farthestLand.distance),
                  y: farthestLand.y,
                  biome: farthestLand.biome,
                }),
          unloadedAtHorizon: raw.unloadedAtHorizon,
          unloadedDistance:
            raw.unloadedDistance === null ? null : Math.round(raw.unloadedDistance),
        });
      });

  const landmarks = discarded
    ? []
    : [...landmarkByBucket.values()]
        .sort(
          (left, right) =>
            horizonSalienceTier(left.name) - horizonSalienceTier(right.name) ||
            left.distance - right.distance ||
            left.name.localeCompare(right.name)
        )
        .slice(0, config.maxLandmarks)
        .map((entry) => Object.freeze({ ...entry, distance: Math.round(entry.distance) }));

  const anchorSurfaces = discarded
    ? []
    : [...anchorByBucket.values()]
        .sort(
          (left, right) =>
            horizonSalienceTier(left.name) - horizonSalienceTier(right.name) ||
            left.distance - right.distance ||
            left.name.localeCompare(right.name)
        )
        .slice(0, config.maxAnchorSurfaces)
        .map((surface) => Object.freeze(surface));

  const status: MinecraftHorizonScanStatus = discarded
    ? "discarded"
    : partialReason !== null
      ? "partial"
      : "complete";

  return Object.freeze({
    scope,
    pose,
    config,
    status,
    discardReason,
    partialReason: discarded ? null : partialReason,
    plannedRays,
    completedRays,
    ddaSteps: stats.ddaSteps,
    blockReads: stats.blockReads,
    cacheHits: stats.cacheHits,
    maxVisibleDistance: Math.round(maxVisibleDistance),
    octants: Object.freeze(octants),
    landmarks: Object.freeze(landmarks),
    anchorSurfaces: Object.freeze(anchorSurfaces),
    slices,
    startedAt,
    finishedAt,
    elapsedMs: finishedAt - startedAt,
  });
}

function formatLandTag(sample: MinecraftHorizonLandSample): string {
  const parts: string[] = [];
  if (sample.biome !== null) parts.push(sample.biome);
  parts.push(`y=${sample.y}`);
  return `(${parts.join(", ")}) @${sample.distance}m`;
}

/**
 * Formats one compact, strategy-free observation line describing the 360-degree
 * horizon profile and any distant landmarks. Returns `null` inside enclosed
 * spaces (tunnels, rooms) where no open sightline or distant landmark exists.
 */
export function formatHorizonObservation(
  result: MinecraftHorizonScanResult
): string | null {
  if (result.status === "discarded") return null;
  const hasOpenSightline =
    result.maxVisibleDistance > result.config.minOpenHorizonDistance;
  if (!hasOpenSightline && result.landmarks.length === 0) return null;

  const octantParts: string[] = [];
  for (const entry of result.octants) {
    if (entry.shoreBeyondWater !== null) {
      const waterRange =
        entry.nearestWaterDistance !== null &&
        entry.farthestWaterDistance !== null &&
        entry.farthestWaterDistance > entry.nearestWaterDistance
          ? `${entry.nearestWaterDistance}..${entry.farthestWaterDistance}m`
          : entry.nearestWaterDistance !== null
            ? `${entry.nearestWaterDistance}m`
            : "";
      const waterTag =
        entry.waterY !== null
          ? `water(y=${entry.waterY}${waterRange ? `, ${waterRange}` : ""})`
          : "water";
      octantParts.push(
        `${entry.octant} ${waterTag}->land${formatLandTag(entry.shoreBeyondWater)}`
      );
      continue;
    }
    if (
      entry.farthestWaterDistance !== null &&
      entry.farthestWaterDistance >= 20 &&
      (entry.farthestLand === null ||
        entry.farthestWaterDistance > entry.farthestLand.distance + 8)
    ) {
      const extent = Math.max(
        entry.farthestWaterDistance,
        entry.unloadedDistance ?? 0
      );
      const waterMeta: string[] = [];
      if (entry.waterY !== null) waterMeta.push(`y=${entry.waterY}`);
      if (entry.nearestWaterDistance !== null) {
        waterMeta.push(`from ${entry.nearestWaterDistance}m`);
      }
      if (entry.unloadedAtHorizon) waterMeta.push("unloaded");
      const suffix = waterMeta.length > 0 ? ` (${waterMeta.join(", ")})` : "";
      octantParts.push(`${entry.octant} open water >=${extent}m${suffix}`);
      continue;
    }
    if (entry.farthestLand !== null && entry.farthestLand.distance >= 32) {
      octantParts.push(`${entry.octant} land${formatLandTag(entry.farthestLand)}`);
    }
  }

  const landmarkParts = result.landmarks.map(
    ({ name, position, distance, octant }) =>
      `${name}@(${position.x},${position.y},${position.z}) ${distance}m ${octant}`
  );
  if (octantParts.length === 0 && landmarkParts.length === 0) return null;

  const sections: string[] = [];
  if (octantParts.length > 0) sections.push(octantParts.join("; "));
  if (landmarkParts.length > 0) {
    sections.push(`distant landmarks: ${landmarkParts.join(", ")}`);
  }
  const coverage = result.status === "partial" ? ", partial" : "";
  return `Horizon (${result.scope.dimension}, <=${result.config.maxDistance}m${coverage}): ${sections.join(" | ")}`;
}
