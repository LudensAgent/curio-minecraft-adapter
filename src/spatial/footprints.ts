/**
 * Host-owned persistent visited-footprint ledger for pure-voxel spatial reuse.
 *
 * Records only actual grounded stances measured while online, deduplicated into
 * 4x4x4 spatial buckets so storage stays tiny and never fragments into route
 * segments. Queries return objective spatial facts (`deepest` nearby visited
 * cells or `farthest` visited cells along a caller-selected bearing) verified
 * against currently loaded voxels — never selecting destinations or strategies.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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
  const reference = options.anchor ?? visited.reduce((oldest, entry) => {
    const order = entry.visitedAt - oldest.visitedAt || compareCoordinates(entry, oldest);
    return order < 0 ? entry : oldest;
  }).position;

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
  return {
    bucketCount: visited.length, minX, maxX, minY, maxY, minZ, maxZ,
    spanX: maxX - minX, spanZ: maxZ - minZ, deepest, reference,
    maxRadius: Math.round(maxRadius), farthestByBearing,
  };
}

export function formatVisitedExtentSummary(summary: VisitedExtent): string {
  const { minX, maxX, minY, maxY, minZ, maxZ, reference, deepest, maxRadius, farthestByBearing } = summary;
  const coords = ({ x, y, z }: MinecraftBlockPosition) => `(${x},${y},${z})`;
  const bounds = `visited extent: x=${minX}..${maxX} z=${minZ}..${maxZ} y=${minY}..${maxY}`;
  const origin = `from ${coords(reference)}`;
  const suffix = `; deepest y=${minY} @${coords(deepest.position)})`;
  if (farthestByBearing.length === 0) return `${bounds} (${maxRadius}m radius ${origin}${suffix}`;

  const prefix = `${bounds} (max ${maxRadius}m ${origin}; farthest `;
  const labels = farthestByBearing.map(({ bearing, distance }) => `${bearing} ${distance}m`);
  let remaining = 180 - prefix.length - labels.join(", ").length - suffix.length;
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
  let dirty = false;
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

  function persistNow(): void {
    if (!dirty || config.filePath === undefined) return;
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
    try {
      mkdirSync(dirname(config.filePath), { recursive: true });
      const tmp = `${config.filePath}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, JSON.stringify(payload), "utf8");
      renameSync(tmp, config.filePath);
      dirty = false;
    } catch {
      // Persistence failure never interrupts live gameplay.
    }
  }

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
      dirty = true;
      if (persistThrottleMs === 0 || visitedAt - lastPersistAt >= persistThrottleMs) {
        lastPersistAt = visitedAt;
        persistNow();
      }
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

    flush(): void {
      persistNow();
    },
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

  const candidates = entries
    .filter((entry) => entry.dimension === options.dimension)
    .map((entry) => {
      const dx = entry.position.x + 0.5 - options.center.x;
      const dy = entry.position.y - options.center.y;
      const dz = entry.position.z + 0.5 - options.center.z;
      const horizontalDistance = Math.hypot(dx, dz);
      const distance3d = Math.hypot(dx, dy, dz);
      return { entry, horizontalDistance, distance3d };
    })
    .filter(
      (item) =>
        item.horizontalDistance <= maxHorizontal &&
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
