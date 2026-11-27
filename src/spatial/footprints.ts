/**
 * Host-owned persistent visited-footprint ledger for pure-voxel spatial reuse.
 *
 * Records only actual grounded stances measured while online, deduplicated into
 * 4x4x4 spatial buckets so storage stays tiny and never fragments into route
 * segments. Queries return objective spatial facts (`deepest` nearby visited
 * cells or `farthest` visited cells along a caller-selected bearing) verified
 * against currently loaded voxels — never selecting destinations or strategies.
 */

import { existsSync, readFileSync } from "node:fs";

import { createLedgerFileWriter } from "../inventory/ledger.ts";
import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import { compassLabelFromBearing } from "../perception/sound.ts";
import { AIR_BLOCKS, FLUID_BLOCKS } from "../capabilities/observe.ts";

const BUCKET_SIZE = 4;
const MAX_FOOTPRINT_BUCKETS = 4096;
const DEFAULT_PERSIST_THROTTLE_MS = 5_000;
const CLUSTER_SPACING_HORIZONTAL = 8;

const COMPASS_VECTORS: Readonly<Record<string, { readonly x: number; readonly z: number }>> =
  Object.freeze({
    N: Object.freeze({ x: 0, z: -1 }),
    NE: Object.freeze({ x: Math.SQRT1_2, z: -Math.SQRT1_2 }),
    E: Object.freeze({ x: 1, z: 0 }),
    SE: Object.freeze({ x: Math.SQRT1_2, z: Math.SQRT1_2 }),
    S: Object.freeze({ x: 0, z: 1 }),
    SW: Object.freeze({ x: -Math.SQRT1_2, z: Math.SQRT1_2 }),
    W: Object.freeze({ x: -1, z: 0 }),
    NW: Object.freeze({ x: -Math.SQRT1_2, z: -Math.SQRT1_2 }),
  });

export type MinecraftFootprintDirection =
  | "N"
  | "NE"
  | "E"
  | "SE"
  | "S"
  | "SW"
  | "W"
  | "NW"
  | "any";

export type MinecraftFootprintSurfaceState =
  | "dry_solid"
  | "flooded"
  | "blocked"
  | "unloaded";

export interface MinecraftFootprintFact {
  readonly dimension: string;
  readonly position: MinecraftBlockPosition;
  readonly visitedAt: number;
  readonly stale: boolean;
  readonly fromPriorSession: boolean;
}

export interface VisitedUpperEntry {
  readonly position: MinecraftBlockPosition;
  readonly horizontalDistance: number;
}

export interface VisitedCorridorExit {
  readonly position: MinecraftBlockPosition;
  readonly horizontalDistance: number;
  readonly verticalDelta: number;
  readonly bearing: string;
}

interface VisitedExtent {
  readonly bucketCount: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly spanX: number;
  readonly spanZ: number;
  readonly deepest: MinecraftFootprintFact;
  readonly deepestEntry?: VisitedUpperEntry;
  readonly reference: MinecraftBlockPosition;
  readonly maxRadius: number;
  readonly farthestByBearing: readonly {
    readonly bearing: string;
    readonly distance: number;
    readonly entry: MinecraftFootprintFact;
  }[];
}

function compareCoordinates(a: MinecraftFootprintFact, b: MinecraftFootprintFact): number {
  return a.position.x - b.position.x || a.position.y - b.position.y || a.position.z - b.position.z;
}

function compareRecentVisits(a: MinecraftFootprintFact, b: MinecraftFootprintFact): number {
  return b.visitedAt - a.visitedAt || compareCoordinates(a, b);
}

const MIN_SHAFT_DEPTH = 16;
const MIN_CORRIDOR_EXIT_DEPTH = 12;
const SHAFT_COLLAR_DROP = 8;
const MAX_SHAFT_STEP_DISTANCE = 7.0;
const SURFACE_MOUTH_ROOF_TOLERANCE = 3;

type IndexedBucket = {
  readonly key: string;
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  minFact: MinecraftFootprintFact;
  maxFact: MinecraftFootprintFact;
};

function bucketCoordinates({ x, y, z }: MinecraftBlockPosition) {
  return { bx: Math.floor(x / BUCKET_SIZE), by: Math.floor(y / BUCKET_SIZE), bz: Math.floor(z / BUCKET_SIZE) };
}

function stanceDistance(a: MinecraftBlockPosition, b: MinecraftBlockPosition): number {
  return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
}

function stepWithinShaft(a: IndexedBucket, b: IndexedBucket): boolean {
  const aMin = a.minFact.position;
  const aMax = a.maxFact.position;
  const bMin = b.minFact.position;
  const bMax = b.maxFact.position;
  return (
    stanceDistance(aMin, bMin) <= MAX_SHAFT_STEP_DISTANCE ||
    stanceDistance(aMin, bMax) <= MAX_SHAFT_STEP_DISTANCE ||
    stanceDistance(aMax, bMin) <= MAX_SHAFT_STEP_DISTANCE ||
    stanceDistance(aMax, bMax) <= MAX_SHAFT_STEP_DISTANCE
  );
}

function indexShaftBuckets(
  visited: readonly MinecraftFootprintFact[],
  referenceY: number
) {
  const collarMaxY = Math.floor(referenceY) - SHAFT_COLLAR_DROP;
  const byBucket = new Map<string, IndexedBucket>();
  const exactColTop = new Map<string, number>();
  for (const fact of visited) {
    const { bx, by, bz } = bucketCoordinates(fact.position);
    const ck = `${bx},${bz}`;
    const prevTop = exactColTop.get(ck);
    if (prevTop === undefined || fact.position.y > prevTop) {
      exactColTop.set(ck, fact.position.y);
    }
    const key = `${bx},${by},${bz}`;
    const prev = byBucket.get(key);
    if (prev === undefined) {
      byBucket.set(key, { key, bx, by, bz, minFact: fact, maxFact: fact });
      continue;
    }
    if (
      fact.position.y < prev.minFact.position.y ||
      (fact.position.y === prev.minFact.position.y && compareRecentVisits(fact, prev.minFact) < 0)
    ) {
      prev.minFact = fact;
    }
    if (
      fact.position.y > prev.maxFact.position.y ||
      (fact.position.y === prev.maxFact.position.y && compareRecentVisits(fact, prev.maxFact) < 0)
    ) {
      prev.maxFact = fact;
    }
  }
  const localSurfaceTop = (bx: number, bz: number, fallbackY: number): number => {
    let top1 = Number.NEGATIVE_INFINITY;
    let top2 = Number.NEGATIVE_INFINITY;
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        const y = exactColTop.get(`${bx + dx},${bz + dz}`);
        if (y === undefined) continue;
        if (y >= top1) {
          top2 = top1;
          top1 = y;
        } else if (y > top2) {
          top2 = y;
        }
      }
    }
    if (top2 !== Number.NEGATIVE_INFINITY) return top2;
    if (top1 !== Number.NEGATIVE_INFINITY) return top1;
    return fallbackY;
  };
  const isSurfaceMouth = (bucket: IndexedBucket, mouthFact: MinecraftFootprintFact): boolean => {
    const localTop = localSurfaceTop(bucket.bx, bucket.bz, mouthFact.position.y);
    return (
      mouthFact.position.y > collarMaxY &&
      mouthFact.position.y >= localTop - SURFACE_MOUTH_ROOF_TOLERANCE
    );
  };

  function* nearbyBuckets({ bx, by, bz }: ReturnType<typeof bucketCoordinates>) {
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const neighbor = byBucket.get(`${bx + dx},${by + dy},${bz + dz}`);
          if (neighbor !== undefined) yield neighbor;
        }
      }
    }
  }
  return { byBucket, nearbyBuckets, isSurfaceMouth };
}

/**
 * Resolves the nearest connected surface-level visited shaft mouth for deep
 * underground footprints (`y <= ref.y - 16`) in `O(B)` across 4x4x4 footprint
 * buckets. Adjacent buckets require a stance step of at most 7.0m in 3D.
 * The surface check skips buried cells beneath higher visited
 * surface ground (`y >= secondHighestNeighborColumnY - 3`, ignoring single-column
 * tree/pillar outliers).
 */
function createUpperEntryResolver(
  visited: readonly MinecraftFootprintFact[],
  ref: MinecraftBlockPosition,
  roundDistance: (dist: number) => number
): (point: MinecraftBlockPosition) => VisitedUpperEntry | undefined {
  const { byBucket, nearbyBuckets, isSurfaceMouth } = indexShaftBuckets(visited, ref.y);
  const cache = new Map<string, VisitedUpperEntry | null>();
  return (point: MinecraftBlockPosition): VisitedUpperEntry | undefined => {
    if (ref.y - point.y < MIN_SHAFT_DEPTH) return undefined;
    const { bx, by, bz } = bucketCoordinates(point);
    const startKey = `${bx},${by},${bz}`;
    if (cache.has(startKey)) {
      return cache.get(startKey) ?? undefined;
    }
    const start = byBucket.get(startKey);
    if (start === undefined || isSurfaceMouth(start, start.minFact)) {
      cache.set(startKey, null);
      return undefined;
    }
    const componentKeys: string[] = [startKey];
    const seen = new Set<string>([startKey]);
    const queue: IndexedBucket[] = [start];
    let bestMouth: { readonly fact: MinecraftFootprintFact; readonly dist: number } | null = null;
    const considerMouth = (mouthFact: MinecraftFootprintFact) => {
      const dist = Math.hypot(
        mouthFact.position.x + 0.5 - ref.x,
        mouthFact.position.z + 0.5 - ref.z
      );
      if (
        bestMouth === null ||
        dist < bestMouth.dist - 1e-6 ||
        (Math.abs(dist - bestMouth.dist) <= 1e-6 &&
          (mouthFact.position.y > bestMouth.fact.position.y ||
            (mouthFact.position.y === bestMouth.fact.position.y &&
              compareRecentVisits(mouthFact, bestMouth.fact) < 0)))
      ) {
        bestMouth = { fact: mouthFact, dist };
      }
    };
    while (queue.length > 0) {
      const cur = queue.pop()!;
      if (isSurfaceMouth(cur, cur.maxFact)) {
        considerMouth(cur.maxFact);
      }
      for (const neighbor of nearbyBuckets(cur)) {
        if (seen.has(neighbor.key) || !stepWithinShaft(cur, neighbor)) continue;
        seen.add(neighbor.key);
        if (isSurfaceMouth(neighbor, neighbor.maxFact)) {
          considerMouth(neighbor.maxFact);
        } else {
          componentKeys.push(neighbor.key);
          queue.push(neighbor);
        }
      }
    }
    const resolvedMouth = bestMouth as { readonly fact: MinecraftFootprintFact; readonly dist: number } | null;
    const resolved =
      resolvedMouth === null
        ? null
        : Object.freeze({
            position: resolvedMouth.fact.position,
            horizontalDistance: roundDistance(resolvedMouth.dist),
          });
    for (const k of componentKeys) {
      cache.set(k, resolved);
    }
    return resolved ?? undefined;
  };
}

function oldestVisitedPosition(visited: readonly MinecraftFootprintFact[]): MinecraftBlockPosition {
  return visited.reduce((oldest, entry) => {
    const order = entry.visitedAt - oldest.visitedAt || compareCoordinates(entry, oldest);
    return order < 0 ? entry : oldest;
  }).position;
}

/**
 * Finds the closest surface mouth in the current footprint component.
 * Connectivity is based on retained stances.
 */
export function resolveConnectedSurfaceExit(
  entries: readonly MinecraftFootprintFact[],
  options: {
    readonly dimension: string;
    readonly currentPosition: MinecraftBlockPosition;
    readonly anchor?: MinecraftBlockPosition | null;
  }
): VisitedCorridorExit | null {
  const visited = entries.filter((entry) => entry.dimension === options.dimension);
  if (visited.length === 0) return null;
  const reference = options.anchor ?? oldestVisitedPosition(visited);
  const current = options.currentPosition;
  if (reference.y - current.y < MIN_CORRIDOR_EXIT_DEPTH) return null;

  const { byBucket, nearbyBuckets, isSurfaceMouth } = indexShaftBuckets(visited, reference.y);
  const bucket = bucketCoordinates(current);
  const exact = byBucket.get(`${bucket.bx},${bucket.by},${bucket.bz}`);
  const queue = exact === undefined
    ? [...nearbyBuckets(bucket)].filter((neighbor) =>
        stanceDistance(neighbor.minFact.position, current) <= MAX_SHAFT_STEP_DISTANCE ||
        stanceDistance(neighbor.maxFact.position, current) <= MAX_SHAFT_STEP_DISTANCE
      )
    : [exact];
  if (queue.some((seed) => isSurfaceMouth(seed, seed.minFact))) return null;

  const seen = new Set(queue.map((seed) => seed.key));
  let best: { fact: MinecraftFootprintFact; distance: number } | null = null;
  for (const currentBucket of queue) {
    const fact = currentBucket.maxFact;
    if (isSurfaceMouth(currentBucket, fact)) {
      const distance = Math.hypot(fact.position.x - current.x, fact.position.z - current.z);
      if (
        best === null || distance < best.distance ||
        (distance === best.distance && (
          fact.position.y > best.fact.position.y ||
          (fact.position.y === best.fact.position.y && compareRecentVisits(fact, best.fact) < 0)
        ))
      ) {
        best = { fact, distance };
      }
      continue;
    }
    for (const neighbor of nearbyBuckets(currentBucket)) {
      if (seen.has(neighbor.key) || !stepWithinShaft(currentBucket, neighbor)) continue;
      seen.add(neighbor.key);
      queue.push(neighbor);
    }
  }
  if (best === null) return null;
  const { position } = best.fact;
  const dx = position.x - current.x;
  const dz = position.z - current.z;
  return Object.freeze({
    position,
    horizontalDistance: Math.round(best.distance),
    verticalDelta: position.y - current.y,
    bearing: dx === 0 && dz === 0 ? "here" : compassLabelFromBearing(Math.atan2(-dx, -dz)) ?? "here",
  });
}

/**
 * Measures horizontal distances from the supplied anchor or the earliest
 * retained visit in this dimension. Bucket refresh or eviction can change that visit.
 */
export function summarizeVisitedExtent(
  entries: readonly MinecraftFootprintFact[],
  options: {
    readonly dimension: string;
    readonly anchor?: MinecraftBlockPosition | null;
    readonly maxBearings?: number;
  }
): VisitedExtent | null {
  const visited = entries.filter((entry) => entry.dimension === options.dimension);
  if (visited.length === 0) return null;
  const reference = options.anchor ?? oldestVisitedPosition(visited);

  let deepest = visited[0]!;
  let { x: minX, y: minY, z: minZ } = deepest.position;
  let { x: maxX, y: maxY, z: maxZ } = deepest.position;
  let maxRadius = 0;
  const byBearing = new Map<string, { distanceSquared: number; entry: MinecraftFootprintFact }>();
  for (const entry of visited) {
    const { x, y, z } = entry.position;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
    if (y < deepest.position.y || (y === deepest.position.y && compareRecentVisits(entry, deepest) < 0)) {
      deepest = entry;
    }
    const dx = x - reference.x;
    const dz = z - reference.z;
    maxRadius = Math.max(maxRadius, Math.hypot(dx, dz));
    // Compare squared distances so equal radii share a tie before display rounding.
    const distanceSquared = dx * dx + dz * dz;
    if (distanceSquared < BUCKET_SIZE ** 2) continue;
    const bearing = compassLabelFromBearing(Math.atan2(-dx, -dz))!;
    const previous = byBearing.get(bearing);
    if (
      previous === undefined || distanceSquared > previous.distanceSquared ||
      (distanceSquared === previous.distanceSquared && compareRecentVisits(entry, previous.entry) < 0)
    ) {
      byBearing.set(bearing, { distanceSquared, entry });
    }
  }

  const farthestByBearing = [...byBearing]
    .sort(([, a], [, b]) => b.distanceSquared - a.distanceSquared || compareRecentVisits(a.entry, b.entry))
    .slice(0, Math.max(0, options.maxBearings ?? 4))
    .map(([bearing, { distanceSquared, entry }]) => ({
      bearing, distance: Math.round(Math.sqrt(distanceSquared)), entry,
    }));
  const deepestEntry =
    reference.y - deepest.position.y >= MIN_SHAFT_DEPTH
      ? createUpperEntryResolver(
          visited,
          { x: reference.x + 0.5, y: reference.y, z: reference.z + 0.5 },
          Math.round
        )(deepest.position)
      : undefined;
  return {
    bucketCount: visited.length, minX, maxX, minY, maxY, minZ, maxZ,
    spanX: maxX - minX, spanZ: maxZ - minZ, deepest,
    ...(deepestEntry === undefined ? {} : { deepestEntry }),
    reference,
    maxRadius: Math.round(maxRadius), farthestByBearing,
  };
}

export function formatSpatialMemoryFreshnessNote(options: {
  readonly restoredVoxelBaseline: boolean;
  readonly hasRestoredFacts: boolean;
  readonly staleRestoredEvidence?: boolean;
}): string {
  if (options.staleRestoredEvidence === true) {
    return options.restoredVoxelBaseline || options.hasRestoredFacts
      ? "remembered/restored facts may be stale until re-observed; "
      : "";
  }
  if (options.restoredVoxelBaseline) {
    return "restored voxel corridors remain routable via move.travel_to (verified live along route; prior-session anchors may have changed while offline); ";
  }
  if (options.hasRestoredFacts) {
    return "prior-session anchors may have changed while offline; ";
  }
  return "";
}

export function formatVisitedExtentSummary(summary: VisitedExtent): string {
  const { minX, maxX, minY, maxY, minZ, maxZ, reference, deepest, deepestEntry, maxRadius, farthestByBearing } = summary;
  const coords = ({ x, y, z }: MinecraftBlockPosition) => `(${x},${y},${z})`;
  const bounds = `visited extent: x=${minX}..${maxX} z=${minZ}..${maxZ} y=${minY}..${maxY}`;
  const origin = `from ${coords(reference)}`;
  const entryClause =
    deepestEntry === undefined
      ? ""
      : `, entry @${coords(deepestEntry.position)} ${deepestEntry.horizontalDistance}m`;
  const suffix = `; deepest y=${minY} @${coords(deepest.position)}${entryClause})`;
  if (farthestByBearing.length === 0) return `${bounds} (${maxRadius}m radius ${origin}${suffix}`;

  const prefix = `${bounds} (max ${maxRadius}m ${origin}; farthest `;
  const labels = farthestByBearing.map(({ bearing, distance }) => `${bearing} ${distance}m`);
  const maxChars = deepestEntry === undefined ? 180 : 210;
  let remaining = maxChars - prefix.length - labels.join(", ").length - suffix.length;
  for (const [index, { entry }] of farthestByBearing.entries()) {
    const position = ` @${coords(entry.position)}`;
    if (position.length <= remaining) {
      labels[index] += position;
      remaining -= position.length;
    }
  }
  return prefix + labels.join(", ") + suffix;
}

export interface MinecraftFootprintLedgerConfig {
  readonly filePath?: string;
  readonly staleAfterMs: number;
  readonly worldIdentity: string;
  readonly worldGeneration: string;
  readonly persistThrottleMs?: number;
}

export interface MinecraftFootprintLedger {
  record(dimension: string, position: MinecraftBlockPosition, visitedAt: number): boolean;
  readAll(nowMs: number): readonly MinecraftFootprintFact[];
  flush(): void;
}

interface StoredBucket {
  readonly dimension: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly visitedAt: number;
  readonly persistedFromPriorRun: boolean;
}

interface PersistedFootprintsFile {
  readonly version: 1;
  readonly worldIdentity: string;
  readonly worldGeneration: string;
  readonly buckets: readonly {
    readonly dimension: string;
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly visitedAt: number;
  }[];
}

function bucketKey(dimension: string, x: number, y: number, z: number): string {
  const bx = Math.floor(x / BUCKET_SIZE);
  const by = Math.floor(y / BUCKET_SIZE);
  const bz = Math.floor(z / BUCKET_SIZE);
  return `${dimension}:${bx},${by},${bz}`;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function createMinecraftFootprintLedger(
  config: MinecraftFootprintLedgerConfig
): MinecraftFootprintLedger {
  const staleAfterMs = Math.max(1_000, Math.floor(config.staleAfterMs));
  const persistThrottleMs = Math.max(
    0,
    Math.floor(config.persistThrottleMs ?? DEFAULT_PERSIST_THROTTLE_MS)
  );
  const buckets = new Map<string, StoredBucket>();
  let lastPersistAt = 0;

  if (config.filePath !== undefined && existsSync(config.filePath)) {
    try {
      const raw = JSON.parse(readFileSync(config.filePath, "utf8")) as Partial<PersistedFootprintsFile>;
      if (
        raw !== null &&
        typeof raw === "object" &&
        raw.version === 1 &&
        raw.worldIdentity === config.worldIdentity &&
        raw.worldGeneration === config.worldGeneration &&
        Array.isArray(raw.buckets)
      ) {
        for (const item of raw.buckets) {
          if (
            item === null ||
            typeof item !== "object" ||
            typeof item.dimension !== "string" ||
            item.dimension.length === 0 ||
            !Number.isInteger(item.x) ||
            !Number.isInteger(item.y) ||
            !Number.isInteger(item.z) ||
            typeof item.visitedAt !== "number" ||
            !Number.isFinite(item.visitedAt)
          ) {
            continue;
          }
          const key = bucketKey(item.dimension, item.x, item.y, item.z);
          buckets.set(
            key,
            Object.freeze({
              dimension: item.dimension,
              x: item.x,
              y: item.y,
              z: item.z,
              visitedAt: item.visitedAt,
              persistedFromPriorRun: true,
            })
          );
          if (buckets.size >= MAX_FOOTPRINT_BUCKETS) break;
        }
      }
    } catch {
      // Corrupt or unreadable footprint file starts empty rather than blocking startup.
    }
  }

  const writer = createLedgerFileWriter(config.filePath, () => {
    const payload: PersistedFootprintsFile = {
      version: 1,
      worldIdentity: config.worldIdentity,
      worldGeneration: config.worldGeneration,
      buckets: [...buckets.values()].map((entry) => ({
        dimension: entry.dimension,
        x: entry.x,
        y: entry.y,
        z: entry.z,
        visitedAt: entry.visitedAt,
      })),
    };
    return JSON.stringify(payload);
  });

  return Object.freeze({
    record(
      dimension: string,
      position: MinecraftBlockPosition,
      visitedAt: number
    ): boolean {
      if (
        dimension.length === 0 ||
        dimension === "unknown" ||
        !Number.isFinite(position.x) ||
        !Number.isFinite(position.y) ||
        !Number.isFinite(position.z) ||
        !Number.isFinite(visitedAt)
      ) {
        return false;
      }
      const x = Math.floor(position.x);
      const y = Math.floor(position.y);
      const z = Math.floor(position.z);
      const key = bucketKey(dimension, x, y, z);
      const existing = buckets.get(key);
      if (existing !== undefined) {
        // Keep the deepest standing cell in the bucket without falsifying provenance:
        // a shallower current-session stance must never overwrite a deeper cell's
        // prior-session timestamp or mark it visited in the current session.
        if (y > existing.y) {
          return false;
        }
        const unchanged =
          !existing.persistedFromPriorRun &&
          x === existing.x &&
          y === existing.y &&
          z === existing.z &&
          visitedAt - existing.visitedAt < persistThrottleMs;
        if (unchanged) return false;
        buckets.set(
          key,
          Object.freeze({
            dimension,
            x,
            y,
            z,
            visitedAt,
            persistedFromPriorRun: false,
          })
        );
      } else {
        if (buckets.size >= MAX_FOOTPRINT_BUCKETS) {
          // Evict oldest entry (Map preserves insertion order).
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) {
            buckets.delete(oldestKey);
          }
        }
        buckets.set(
          key,
          Object.freeze({
            dimension,
            x,
            y,
            z,
            visitedAt,
            persistedFromPriorRun: false,
          })
        );
      }
      const schedule = persistThrottleMs === 0 || visitedAt - lastPersistAt >= persistThrottleMs;
      if (schedule) lastPersistAt = visitedAt;
      writer.markDirty(schedule);
      return true;
    },

    readAll(nowMs: number): readonly MinecraftFootprintFact[] {
      return Object.freeze(
        [...buckets.values()].map((entry) =>
          Object.freeze({
            dimension: entry.dimension,
            position: Object.freeze({ x: entry.x, y: entry.y, z: entry.z }),
            visitedAt: entry.visitedAt,
            stale: entry.persistedFromPriorRun || nowMs - entry.visitedAt > staleAfterMs,
            fromPriorSession: entry.persistedFromPriorRun,
          })
        )
      );
    },

    flush: writer.flush,
  });
}

export type BlockReadSeam = (
  positions: readonly MinecraftBlockPosition[]
) => {
  readonly facts: readonly { readonly status: string; readonly block: string | null }[];
};

function isPassableDry(block: string): boolean {
  return AIR_BLOCKS.has(block);
}

function classifySurfaceStates(
  positions: readonly MinecraftBlockPosition[],
  readBlocks: BlockReadSeam | undefined
): readonly MinecraftFootprintSurfaceState[] {
  if (readBlocks === undefined || positions.length === 0) {
    return positions.map(() => "unloaded");
  }
  const probeCoords: MinecraftBlockPosition[] = [];
  for (const pos of positions) {
    probeCoords.push(
      { x: pos.x, y: pos.y - 1, z: pos.z },
      { x: pos.x, y: pos.y, z: pos.z },
      { x: pos.x, y: pos.y + 1, z: pos.z }
    );
  }
  const observedFacts: { readonly status: string; readonly block: string | null }[] = [];
  for (let offset = 0; offset < probeCoords.length; offset += 32) {
    const chunk = probeCoords.slice(offset, offset + 32);
    const res = readBlocks(chunk).facts;
    for (const item of res) observedFacts.push(item);
  }
  const states: MinecraftFootprintSurfaceState[] = [];
  for (let i = 0; i < positions.length; i += 1) {
    const floor = observedFacts[i * 3];
    const feet = observedFacts[i * 3 + 1];
    const head = observedFacts[i * 3 + 2];
    if (
      floor?.status !== "observed" ||
      feet?.status !== "observed" ||
      head?.status !== "observed" ||
      floor.block === null ||
      feet.block === null ||
      head.block === null
    ) {
      states.push("unloaded");
      continue;
    }
    if (FLUID_BLOCKS.has(feet.block) || FLUID_BLOCKS.has(head.block)) {
      states.push("flooded");
      continue;
    }
    if (
      AIR_BLOCKS.has(floor.block) ||
      FLUID_BLOCKS.has(floor.block) ||
      !isPassableDry(feet.block) ||
      !isPassableDry(head.block)
    ) {
      states.push("blocked");
      continue;
    }
    states.push("dry_solid");
  }
  return states;
}

function checkAdjacentUnknown(
  positions: readonly MinecraftBlockPosition[],
  bearing: { readonly x: number; readonly z: number } | null,
  readBlocks: BlockReadSeam | undefined
): readonly (boolean | null)[] {
  if (readBlocks === undefined || bearing === null || positions.length === 0) {
    return positions.map(() => null);
  }
  const stepX = Math.round(bearing.x * 2);
  const stepZ = Math.round(bearing.z * 2);
  const aheadCoords = positions.map((pos) => ({
    x: pos.x + stepX,
    y: pos.y,
    z: pos.z + stepZ,
  }));
  const results: (boolean | null)[] = [];
  for (let offset = 0; offset < aheadCoords.length; offset += 32) {
    const chunk = aheadCoords.slice(offset, offset + 32);
    const facts = readBlocks(chunk).facts;
    for (const fact of facts) {
      results.push(fact?.status !== "observed");
    }
  }
  return results;
}

export interface DeepestFootprintMatch {
  readonly position: MinecraftBlockPosition;
  readonly y: number;
  readonly horizontalDistance: number;
  readonly distance3d: number;
  readonly visitedAt: number;
  readonly stale: boolean;
  readonly fromPriorSession: boolean;
  readonly surfaceState: MinecraftFootprintSurfaceState;
  readonly upperEntry?: VisitedUpperEntry;
}

export interface DeepestFootprintQueryOptions {
  readonly dimension: string;
  readonly center: { readonly x: number; readonly y: number; readonly z: number };
  readonly maxHorizontalDistance?: number;
  readonly maxY?: number;
  readonly excludeFluids?: boolean;
  readonly limit?: number;
  readonly readBlocks?: BlockReadSeam;
}

export function queryDeepestFootprints(
  entries: readonly MinecraftFootprintFact[],
  options: DeepestFootprintQueryOptions
): { readonly points: readonly DeepestFootprintMatch[]; readonly truncated: boolean } {
  const maxHorizontal = options.maxHorizontalDistance ?? 64;
  const excludeFluids = options.excludeFluids ?? true;
  const limit = options.limit ?? 5;
  const dimEntries = entries.filter((entry) => entry.dimension === options.dimension);
  const resolveUpperEntry = createUpperEntryResolver(dimEntries, options.center, round1);

  const candidates = dimEntries
    .map((entry) => {
      const dx = entry.position.x + 0.5 - options.center.x;
      const dy = entry.position.y - options.center.y;
      const dz = entry.position.z + 0.5 - options.center.z;
      const horizontalDistance = Math.hypot(dx, dz);
      const distance3d = Math.hypot(dx, dy, dz);
      const upperEntry = resolveUpperEntry(entry.position);
      return { entry, horizontalDistance, distance3d, upperEntry };
    })
    .filter(
      (item) =>
        (item.horizontalDistance <= maxHorizontal ||
          (item.upperEntry !== undefined && item.upperEntry.horizontalDistance <= maxHorizontal)) &&
        (options.maxY === undefined || item.entry.position.y <= options.maxY)
    )
    .sort(
      (left, right) =>
        left.entry.position.y - right.entry.position.y ||
        left.horizontalDistance - right.horizontalDistance ||
        right.entry.visitedAt - left.entry.visitedAt
    );

  // Verify live surface state on top candidates before cluster deduplication.
  const verifyCap = Math.min(candidates.length, Math.max(limit * 8, 48));
  const slice = candidates.slice(0, verifyCap);
  const states = classifySurfaceStates(
    slice.map((item) => item.entry.position),
    options.readBlocks
  );

  const selected: DeepestFootprintMatch[] = [];
  let eligibleClusters = 0;

  for (let i = 0; i < slice.length; i += 1) {
    const surfaceState = states[i] ?? "unloaded";
    if (excludeFluids && surfaceState === "flooded") continue;
    if (surfaceState === "blocked") continue;
    const item = slice[i]!;
    const tooClose = selected.some(
      (chosen) =>
        Math.hypot(
          chosen.position.x - item.entry.position.x,
          chosen.position.z - item.entry.position.z
        ) < CLUSTER_SPACING_HORIZONTAL
    );
    if (tooClose) continue;
    eligibleClusters += 1;
    if (selected.length < limit) {
      selected.push(
        Object.freeze({
          position: item.entry.position,
          y: item.entry.position.y,
          horizontalDistance: round1(item.horizontalDistance),
          distance3d: round1(item.distance3d),
          visitedAt: item.entry.visitedAt,
          stale: item.entry.stale,
          fromPriorSession: item.entry.fromPriorSession,
          surfaceState,
          ...(item.upperEntry === undefined ? {} : { upperEntry: item.upperEntry }),
        })
      );
    }
  }

  return Object.freeze({
    points: Object.freeze(selected),
    truncated: eligibleClusters > limit || candidates.length > verifyCap,
  });
}

export interface FarthestFootprintMatch {
  readonly position: MinecraftBlockPosition;
  readonly along: number;
  readonly lateral: number;
  readonly horizontalDistance: number;
  readonly distance3d: number;
  readonly y: number;
  readonly visitedAt: number;
  readonly stale: boolean;
  readonly fromPriorSession: boolean;
  readonly surfaceState: MinecraftFootprintSurfaceState;
  readonly adjacentUnknown: boolean | null;
}

export interface FarthestFootprintQueryOptions {
  readonly dimension: string;
  readonly origin: { readonly x: number; readonly y: number; readonly z: number };
  readonly direction: MinecraftFootprintDirection;
  readonly coneHalfAngleDeg?: number;
  readonly yBand?: { readonly min?: number; readonly max?: number };
  readonly excludeFluids?: boolean;
  readonly limit?: number;
  readonly readBlocks?: BlockReadSeam;
}

export function queryFarthestFootprints(
  entries: readonly MinecraftFootprintFact[],
  options: FarthestFootprintQueryOptions
): { readonly points: readonly FarthestFootprintMatch[]; readonly truncated: boolean } {
  const bearing =
    options.direction === "any" ? null : (COMPASS_VECTORS[options.direction] ?? null);
  const halfAngleRad = ((options.coneHalfAngleDeg ?? 35) * Math.PI) / 180;
  const minCos = Math.cos(halfAngleRad);
  const excludeFluids = options.excludeFluids ?? true;
  const limit = options.limit ?? 5;

  const candidates = entries
    .filter((entry) => {
      if (entry.dimension !== options.dimension) return false;
      if (options.yBand?.min !== undefined && entry.position.y < options.yBand.min) {
        return false;
      }
      if (options.yBand?.max !== undefined && entry.position.y > options.yBand.max) {
        return false;
      }
      return true;
    })
    .map((entry) => {
      const dx = entry.position.x + 0.5 - options.origin.x;
      const dy = entry.position.y - options.origin.y;
      const dz = entry.position.z + 0.5 - options.origin.z;
      const horizontalDistance = Math.hypot(dx, dz);
      const distance3d = Math.hypot(dx, dy, dz);
      if (bearing === null) {
        return {
          entry,
          along: horizontalDistance,
          lateral: 0,
          horizontalDistance,
          distance3d,
          inCone: horizontalDistance > 0.5,
        };
      }
      const along = dx * bearing.x + dz * bearing.z;
      const lateral = Math.abs(dx * -bearing.z + dz * bearing.x);
      const inCone =
        along > 0.5 &&
        horizontalDistance > 0.5 &&
        along / horizontalDistance >= minCos - 1e-6;
      return { entry, along, lateral, horizontalDistance, distance3d, inCone };
    })
    .filter((item) => item.inCone)
    .sort(
      (left, right) =>
        right.along - left.along ||
        left.lateral - right.lateral ||
        right.entry.visitedAt - left.entry.visitedAt
    );

  const verifyCap = Math.min(candidates.length, Math.max(limit * 8, 48));
  const slice = candidates.slice(0, verifyCap);
  const states = classifySurfaceStates(
    slice.map((item) => item.entry.position),
    options.readBlocks
  );
  const frontiers = checkAdjacentUnknown(
    slice.map((item) => item.entry.position),
    bearing,
    options.readBlocks
  );

  const selected: FarthestFootprintMatch[] = [];
  let eligibleClusters = 0;

  for (let i = 0; i < slice.length; i += 1) {
    const surfaceState = states[i] ?? "unloaded";
    if (excludeFluids && surfaceState === "flooded") continue;
    if (surfaceState === "blocked") continue;
    const item = slice[i]!;
    const tooClose = selected.some(
      (chosen) =>
        Math.hypot(
          chosen.position.x - item.entry.position.x,
          chosen.position.z - item.entry.position.z
        ) < CLUSTER_SPACING_HORIZONTAL
    );
    if (tooClose) continue;
    eligibleClusters += 1;
    if (selected.length < limit) {
      selected.push(
        Object.freeze({
          position: item.entry.position,
          along: round1(item.along),
          lateral: round1(item.lateral),
          horizontalDistance: round1(item.horizontalDistance),
          distance3d: round1(item.distance3d),
          y: item.entry.position.y,
          visitedAt: item.entry.visitedAt,
          stale: item.entry.stale,
          fromPriorSession: item.entry.fromPriorSession,
          surfaceState,
          adjacentUnknown: frontiers[i] ?? null,
        })
      );
    }
  }

  return Object.freeze({
    points: Object.freeze(selected),
    truncated: eligibleClusters > limit || candidates.length > verifyCap,
  });
}
