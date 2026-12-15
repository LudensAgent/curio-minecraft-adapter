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
import { AIR_BLOCKS, BODY_PASSABLE, FLUID_BLOCKS } from "../capabilities/observe.ts";
import type { MinecraftRouteVec3 } from "./navigation-types.ts";

const BUCKET_SIZE = 4;
const MAX_FOOTPRINT_BUCKETS = 8192;
const DEFAULT_PERSIST_THROTTLE_MS = 5_000;
const CLUSTER_SPACING_HORIZONTAL = 8;
const COMPASS_ORDER = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
const MIN_COVERAGE_GAP_RADIUS = 32;
const COVERAGE_GAP_RATIO = 0.4;
const MIN_SHORT_BEARING_THRESHOLD = 24;
const DEFAULT_MAX_BIOMES = 4;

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
  readonly biome?: string;
}

export interface VisitedUpperEntry {
  readonly position: MinecraftBlockPosition;
  readonly horizontalDistance: number;
  readonly waypoints?: readonly MinecraftBlockPosition[];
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
  readonly connectedShaft?: {
    readonly deepest: MinecraftFootprintFact;
    readonly entry: VisitedUpperEntry;
  };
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

function compareEarliestVisits(a: MinecraftFootprintFact, b: MinecraftFootprintFact): number {
  return a.visitedAt - b.visitedAt || compareCoordinates(a, b);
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

type IndexedMouth = {
  readonly fact: MinecraftFootprintFact;
  readonly alternate?: MinecraftFootprintFact;
};

function bucketCoordinates({ x, y, z }: MinecraftBlockPosition) {
  return { bx: Math.floor(x / BUCKET_SIZE), by: Math.floor(y / BUCKET_SIZE), bz: Math.floor(z / BUCKET_SIZE) };
}

function* neighboringBuckets<T>(
  index: ReadonlyMap<string, T>,
  { bx, by, bz }: ReturnType<typeof bucketCoordinates>,
  radius = 1
): IterableIterator<T> {
  for (let dx = -radius; dx <= radius; dx += 1) {
    for (let dy = -radius; dy <= radius; dy += 1) {
      for (let dz = -radius; dz <= radius; dz += 1) {
        const neighbor = index.get(`${bx + dx},${by + dy},${bz + dz}`);
        if (neighbor !== undefined) yield neighbor;
      }
    }
  }
}

function stanceDistance(a: MinecraftBlockPosition, b: MinecraftBlockPosition): number {
  return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
}

function isFoliageOrCanopySupport(block: string): boolean {
  return block.endsWith("_leaves") || block.endsWith("_sapling") ||
    block === "vine" || block === "cave_vines" || block === "cave_vines_plant" ||
    block === "scaffolding" || block === "cocoa" || block === "ladder";
}

function cachedBlockReads(readBlocks: BlockReadSeam): BlockReadSeam {
  const cache = new Map<string, ReturnType<BlockReadSeam>["facts"][number]>();
  return (positions) => {
    const pending = new Map<string, MinecraftBlockPosition>();
    const keys = positions.map((position) => {
      const { x, y, z } = position;
      const key = `${x},${y},${z}`;
      if (!cache.has(key)) pending.set(key, position);
      return key;
    });
    const entries = [...pending];
    for (let offset = 0; offset < entries.length; offset += 32) {
      const chunk = entries.slice(offset, offset + 32);
      const { facts } = readBlocks(chunk.map(([, position]) => position));
      chunk.forEach(([key], index) => {
        const fact = facts[index] ?? { status: "unloaded", block: null };
        cache.set(key, {
          status: fact.status,
          block: fact.block === null ? null : fact.block.replace(/^minecraft:/, ""),
        });
      });
    }
    return { facts: keys.map((key) => cache.get(key)!) };
  };
}

export function isSealedVerticalStep(
  read: BlockReadSeam,
  a: MinecraftBlockPosition,
  b: MinecraftBlockPosition,
  isBlocking: (fact: ReturnType<BlockReadSeam>["facts"][number]) => boolean
): boolean {
  if (a.y === b.y) return false;
  const dx = Math.abs(b.x - a.x);
  const dz = Math.abs(b.z - a.z);
  const lower = a.y < b.y ? a : b;
  const upper = a.y < b.y ? b : a;
  const dy = upper.y - lower.y;
  // Multi-block vertical transition (e.g., standing atop a 1-block seal above
  // a tunnel ceiling): if `upper` rests on an observed solid block and every
  // cardinal step from `upper` toward `lower` is blocked at `[upper.y, upper.y+1]`,
  // no 2-block-tall body can leave `upper` toward `lower`.
  if (dy >= 2 && (dx > 0 || dz > 0)) {
    const underUpper = read([{ x: upper.x, y: upper.y - 1, z: upper.z }]).facts[0]!;
    if (isBlocking(underUpper)) {
      const exits: MinecraftBlockPosition[] = [];
      if (lower.x !== upper.x) {
        exits.push({ x: upper.x + Math.sign(lower.x - upper.x), y: upper.y, z: upper.z });
      }
      if (lower.z !== upper.z) {
        exits.push({ x: upper.x, y: upper.y, z: upper.z + Math.sign(lower.z - upper.z) });
      }
      const allExitsBlocked = exits.every((exit) =>
        read([exit, { x: exit.x, y: exit.y + 1, z: exit.z }]).facts.some(isBlocking)
      );
      if (allExitsBlocked) return true;
    }
  }
  // Continuous horizontal separating slab between stacked tunnels (e.g., a
  // solid floor/ceiling layer at `sepY` with `lower.y + 2 <= sepY <= upper.y - 1`):
  // if every column in the footprint bounding box blocks `sepY` (either directly
  // observed solid at `sepY`, or an unobserved buried wall cell sandwiched by
  // observed solids at `sepY - 1` and `sepY + 1`), no stair or shaft can cross.
  if (
    dy >= 3 &&
    (dx > 0 || dz > 0) &&
    dx <= BUCKET_SIZE &&
    dz <= BUCKET_SIZE &&
    (dx + 1) * (dz + 1) <= 16
  ) {
    const minX = Math.min(lower.x, upper.x);
    const maxX = Math.max(lower.x, upper.x);
    const minZ = Math.min(lower.z, upper.z);
    const maxZ = Math.max(lower.z, upper.z);
    const interiorColumns: { readonly x: number; readonly z: number }[] = [];
    for (let x = minX; x <= maxX; x += 1) {
      for (let z = minZ; z <= maxZ; z += 1) {
        if ((x === lower.x && z === lower.z) || (x === upper.x && z === upper.z)) continue;
        interiorColumns.push({ x, z });
      }
    }
    for (let sepY = lower.y + 2; sepY <= upper.y - 1; sepY += 1) {
      const endpointFacts = read([
        { x: lower.x, y: sepY, z: lower.z },
        { x: upper.x, y: sepY, z: upper.z },
      ]).facts;
      if (!isBlocking(endpointFacts[0]!) || !isBlocking(endpointFacts[1]!)) continue;
      if (interiorColumns.length === 0) return true;
      const slabFacts = read(
        interiorColumns.map(({ x, z }) => ({ x, y: sepY, z }))
      ).facts;
      const unobservedColumns: { readonly x: number; readonly z: number }[] = [];
      let openColumn = false;
      for (let i = 0; i < interiorColumns.length; i += 1) {
        const fact = slabFacts[i]!;
        if (isBlocking(fact)) continue;
        if (fact.status === "observed") {
          openColumn = true;
          break;
        }
        unobservedColumns.push(interiorColumns[i]!);
      }
      if (openColumn) continue;
      if (unobservedColumns.length === 0) return true;
      const bracketFacts = read(
        unobservedColumns.flatMap(({ x, z }) => [
          { x, y: sepY - 1, z },
          { x, y: sepY + 1, z },
        ])
      ).facts;
      const allSandwiched = unobservedColumns.every((_, i) =>
        isBlocking(bracketFacts[i * 2]!) && isBlocking(bracketFacts[i * 2 + 1]!)
      );
      if (allSandwiched) return true;
    }
  }
  // Straight 2- to 4-block stair step straddling interior columns (up to one
  // 4x4x4 bucket leapfrog, e.g., (-32,55) to (-36,51) across a sealed tread at
  // (-35,52)): blocked when any interior column blocks passing at midY AND
  // blocks stepping over midY+1 into the next lower column. Keep axial-only so
  // L-turns do not sample solid corner rock outside the corridor.
  if (
    (dx >= 2 && dx <= BUCKET_SIZE && dz === 0) ||
    (dz >= 2 && dz <= BUCKET_SIZE && dx === 0)
  ) {
    const steps = Math.max(dx, dz);
    const stepX = Math.sign(lower.x - upper.x);
    const stepZ = Math.sign(lower.z - upper.z);
    for (let i = 1; i < steps; i += 1) {
      const mx = upper.x + stepX * i;
      const mz = upper.z + stepZ * i;
      const midY = Math.round(upper.y + ((lower.y - upper.y) * i) / steps);
      const { facts } = read([
        { x: mx, y: midY, z: mz },
        { x: mx, y: midY + 1, z: mz },
        { x: mx, y: midY + 2, z: mz },
        { x: mx + stepX, y: midY + 2, z: mz + stepZ },
      ]);
      const midBlocked = isBlocking(facts[0]!) || isBlocking(facts[1]!);
      const overBlocked =
        isBlocking(facts[1]!) || isBlocking(facts[2]!) || isBlocking(facts[3]!);
      if (midBlocked && overBlocked) return true;
    }
  }
  return false;
}

function indexShaftBuckets(
  visited: readonly MinecraftFootprintFact[],
  referenceY: number,
  readBlocks: BlockReadSeam | undefined
) {
  const collarMaxY = Math.floor(referenceY) - SHAFT_COLLAR_DROP;
  const byBucket = new Map<string, IndexedBucket>();
  const byColumn = new Map<string, number[]>();
  const colElevations = new Map<string, Set<number>>();
  const disqualified = new Set<MinecraftFootprintFact>();
  const read = readBlocks === undefined ? undefined : cachedBlockReads(readBlocks);
  if (read !== undefined) {
    const collarFacts = visited.filter(({ position }) => position.y > collarMaxY);
    const states = classifySurfaceStates(
      collarFacts.map(({ position }) => position),
      read,
      isFoliageOrCanopySupport
    );
    for (const [index, state] of states.entries()) {
      if (state === "blocked" || state === "flooded") disqualified.add(collarFacts[index]!);
    }
  }
  for (const fact of visited) {
    const { x, y, z } = fact.position;
    const column = `${x},${z}`;
    const heights = byColumn.get(column);
    if (heights === undefined) byColumn.set(column, [y]);
    else heights.push(y);
    const { bx, by, bz } = bucketCoordinates(fact.position);
    if (!disqualified.has(fact)) {
      const key = `${bx},${bz}`;
      const elevations = colElevations.get(key) ?? new Set<number>();
      elevations.add(fact.position.y);
      colElevations.set(key, elevations);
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
  function* neighboringColumnKeys({ bx, bz }: IndexedBucket) {
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        yield `${bx + dx},${bz + dz}`;
      }
    }
  }
  const neighboringColumns = (bucket: IndexedBucket) =>
    [...neighboringColumnKeys(bucket)]
      .map((key) => colElevations.get(key))
      .filter((elevations) => elevations !== undefined)
      .map((elevations) => [...elevations]);

  const hasGroundPlane = (columns: readonly number[][], y: number): boolean => {
    const peersInBand = (low: number, high: number) =>
      columns.filter((elevations) => elevations.some((height) => height >= low && height <= high)).length;
    const groundPeers = peersInBand(y - 2, y + 3);
    if (groundPeers < 4) return false;
    const upperElevations = new Set(columns.flat().filter((height) => height > y + SURFACE_MOUTH_ROOF_TOLERANCE));
    return [...upperElevations].every((height) => peersInBand(height - 2, height + 2) < groundPeers);
  };
  const isSurfaceMouth = (bucket: IndexedBucket, mouthFact: MinecraftFootprintFact): boolean => {
    const { y } = mouthFact.position;
    if (y <= collarMaxY || disqualified.has(mouthFact)) return false;
    const columns = neighboringColumns(bucket);
    const tops = columns.map((elevations) => Math.max(...elevations)).sort((a, b) => b - a);
    const localTop = tops[1] ?? tops[0] ?? y;
    return y >= localTop - SURFACE_MOUTH_ROOF_TOLERANCE || hasGroundPlane(columns, y);
  };

  const classifyMouth = (bucket: IndexedBucket): IndexedMouth | null => {
    const { minFact, maxFact } = bucket;
    if (!isSurfaceMouth(bucket, maxFact)) {
      return minFact !== maxFact && isSurfaceMouth(bucket, minFact) ? { fact: minFact } : null;
    }
    if (maxFact.position.y - minFact.position.y < 2 || !isSurfaceMouth(bucket, minFact)) {
      return { fact: maxFact };
    }

    // Prefer a stair top unless the lower stance already reaches neighboring ground.
    const ownColumn = `${bucket.bx},${bucket.bz}`;
    const neighborGround = [...neighboringColumnKeys(bucket)].flatMap((key) => {
      if (key === ownColumn) return [];
      const collar = [...(colElevations.get(key) ?? [])].filter((y) => y > collarMaxY);
      return collar.length === 0 ? [] : [Math.min(...collar)];
    }).sort((a, b) => a - b);
    if (neighborGround.length === 0) return { fact: maxFact };
    const mid = Math.floor(neighborGround.length / 2);
    const groundY = neighborGround.length % 2 === 0
      ? (neighborGround[mid - 1]! + neighborGround[mid]!) / 2
      : neighborGround[mid]!;
    return minFact.position.y >= groundY - 1 ? { fact: minFact, alternate: maxFact } : { fact: maxFact };
  };
  const indexedMouths = new Map<IndexedBucket, IndexedMouth | null>();
  const readMouth = (bucket: IndexedBucket): IndexedMouth | null => {
    const cached = indexedMouths.get(bucket);
    if (cached !== undefined) return cached;
    const mouth = classifyMouth(bucket);
    indexedMouths.set(bucket, mouth);
    return mouth;
  };

  const nearbyBuckets = (coords: ReturnType<typeof bucketCoordinates>) => neighboringBuckets(byBucket, coords);
  const blocksBody = ({ status, block }: ReturnType<BlockReadSeam>["facts"][number]) =>
    status === "observed" && block !== null && (FLUID_BLOCKS.has(block) || !BODY_PASSABLE.has(block));
  const isObservedPassable = ({ status, block }: ReturnType<BlockReadSeam>["facts"][number]) =>
    status === "observed" && block !== null && !FLUID_BLOCKS.has(block) && BODY_PASSABLE.has(block);
  const isBlockingWallColumn = (
    facts: readonly ReturnType<BlockReadSeam>["facts"][number][]
  ): boolean => {
    const b0 = blocksBody(facts[0]!);
    const b1 = blocksBody(facts[1]!);
    const b2 = blocksBody(facts[2]!);
    const b3 = blocksBody(facts[3]!);
    // Observed solids at both body heights [sampleY, sampleY+1] eliminate every 2-high window in [-1..+2].
    if (b1 && b2) return true;
    // Underground tunnel walls rarely expose the buried cell below the floor or above the ceiling;
    // two adjacent observed solids with zero observed passable cells still prove a solid partition.
    if (facts.some(isObservedPassable)) return false;
    return (b0 && b1) || (b2 && b3);
  };
  const isSameColumnShaftChute = ({ x, y, z }: MinecraftBlockPosition): boolean =>
    byColumn.get(`${x},${z}`)?.some((otherY) => otherY !== y && Math.abs(otherY - y) <= 8) ?? false;
  const isUnsupportedRelayStance = (pos: MinecraftBlockPosition): boolean => {
    if (read === undefined) return false;
    const { facts } = read([{ ...pos, y: pos.y - 1 }, pos, { ...pos, y: pos.y + 1 }]);
    if (blocksBody(facts[1]!) || blocksBody(facts[2]!)) return true;
    const floor = facts[0]!;
    return floor.status === "observed" && floor.block !== null &&
      (FLUID_BLOCKS.has(floor.block) || (AIR_BLOCKS.has(floor.block) && !isSameColumnShaftChute(pos)));
  };
  const hasObservedSolidWallBetween = (a: MinecraftBlockPosition, b: MinecraftBlockPosition): boolean => {
    if (read === undefined) return false;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const totalSteps = Math.abs(dx) + Math.abs(dz);
    if (totalSteps === 0) {
      if (Math.abs(b.y - a.y) <= 2) return false;
      const column: MinecraftBlockPosition[] = [];
      for (let y = Math.min(a.y, b.y) + 2; y < Math.max(a.y, b.y); y += 1) {
        column.push({ x: a.x, y, z: a.z });
      }
      return column.length > 0 && read(column).facts.some(blocksBody);
    }
    let { x, z } = a;
    let crossedX = 0;
    let crossedZ = 0;
    // Walk the interior grid columns crossed by the line between stance centers.
    while (x !== b.x || z !== b.z) {
      const nextX = dx === 0 ? Infinity : (crossedX + 0.5) / Math.abs(dx);
      const nextZ = dz === 0 ? Infinity : (crossedZ + 0.5) / Math.abs(dz);
      if (nextX <= nextZ) {
        x += Math.sign(dx);
        crossedX += 1;
      }
      if (nextZ <= nextX) {
        z += Math.sign(dz);
        crossedZ += 1;
      }
      if (x === b.x && z === b.z) break;
      const progress = (crossedX + crossedZ) / totalSteps;
      const sampleY = Math.round(a.y + (b.y - a.y) * progress);
      const { facts } = read([-1, 0, 1, 2].map((dy) => ({ x, y: sampleY + dy, z })));
      if (isBlockingWallColumn(facts)) {
        return true;
      }
    }
    return false;
  };
  const connectsStances = (a: MinecraftBlockPosition, b: MinecraftBlockPosition): boolean => {
    // A sparsely sampled staircase can retain a single stance per vertical bucket.
    if (Math.abs(a.y - b.y) > BUCKET_SIZE) return false;
    const distance = stanceDistance(a, b);
    if (distance > MAX_SHAFT_STEP_DISTANCE) return false;
    if (read === undefined) return true;
    const stances = [a, { ...a, y: a.y + 1 }, b, { ...b, y: b.y + 1 }];
    if (a.x === b.x && a.z === b.z) {
      for (let y = Math.min(a.y, b.y) + 2; y < Math.max(a.y, b.y); y += 1) {
        stances.push({ x: a.x, y, z: a.z });
      }
    }
    const { facts: bodyCells } = read(stances);
    if (bodyCells.some(blocksBody)) return false;
    if (isSealedVerticalStep(read, a, b, blocksBody)) return false;
    if (distance <= 1.8) return true;
    return !hasObservedSolidWallBetween(a, b);
  };
  const connectsToStance = (from: IndexedBucket, to: MinecraftBlockPosition): boolean =>
    connectsStances(from.minFact.position, to) || connectsStances(from.maxFact.position, to);
  // The closest boundary stances can be one step apart even when bucket minima differ by four blocks.
  const connectsBuckets = (a: IndexedBucket, b: IndexedBucket): boolean =>
    connectsToStance(a, b.minFact.position) || connectsToStance(a, b.maxFact.position);

  const walkShaft = (seeds: readonly IndexedBucket[], followCollar = false) => {
    const queue = [...seeds];
    const parents = new Map<string, IndexedBucket | null>(seeds.map((seed) => [seed.key, null]));
    const depths = new Map<string, number>(seeds.map((seed) => [seed.key, 0]));
    const mouths = new Map<IndexedBucket, { fact: MinecraftFootprintFact; from: IndexedBucket | null; hops: number }>();
    for (let head = 0; head < queue.length; head += 1) {
      const current = queue[head]!;
      const currentDepth = depths.get(current.key) ?? 0;
      const seedMouth = readMouth(current);
      if (seedMouth !== null) {
        if (!mouths.has(current)) mouths.set(current, { fact: seedMouth.fact, from: null, hops: currentDepth });
        if (!followCollar) continue;
      }
      for (const neighbor of nearbyBuckets(current)) {
        if (parents.has(neighbor.key) || !connectsBuckets(current, neighbor)) continue;
        const nextDepth = currentDepth + 1;
        const mouth = readMouth(neighbor);
        if (mouth === null) {
          if (seedMouth !== null) continue;
          parents.set(neighbor.key, current);
          depths.set(neighbor.key, nextDepth);
          queue.push(neighbor);
          continue;
        }
        const fact = mouth.alternate !== undefined && !connectsToStance(current, mouth.fact.position)
          ? mouth.alternate : mouth.fact;
        const previous = mouths.get(neighbor);
        if (
          previous === undefined ||
          (previous.fact !== mouth.fact && fact === mouth.fact)
        ) {
          mouths.set(neighbor, { fact, from: current, hops: previous === undefined ? nextDepth : Math.min(previous.hops, nextDepth) });
        }
        if (followCollar) {
          parents.set(neighbor.key, current);
          depths.set(neighbor.key, nextDepth);
          queue.push(neighbor);
        }
      }
    }
    const groundMouths = new Map<string, number>();
    if (mouths.size > 1) {
      for (const [bucket, { fact }] of mouths) {
        const { y } = fact.position;
        if (!hasGroundPlane(neighboringColumns(bucket), y)) continue;
        const key = `${bucket.bx},${bucket.bz}`;
        groundMouths.set(key, Math.min(groundMouths.get(key) ?? y, y));
      }
    }
    // Another branch can reach an outlier without passing through the ground mouth.
    const candidates = [...mouths].flatMap(([bucket, mouth]) => {
      const aboveGroundMouth = (fact: MinecraftFootprintFact) => [...neighboringColumnKeys(bucket)].some((key) =>
        fact.position.y > (groundMouths.get(key) ?? Infinity) + SURFACE_MOUTH_ROOF_TOLERANCE
      );
      if (aboveGroundMouth(mouth.fact)) return [];
      const alternate = followCollar ? readMouth(bucket)?.alternate : undefined;
      return alternate !== undefined && alternate !== mouth.fact && !aboveGroundMouth(alternate) &&
        (mouth.from === null || connectsToStance(mouth.from, alternate.position) ||
          (alternate.position.y > mouth.fact.position.y && connectsStances(mouth.fact.position, alternate.position)))
        ? [mouth, { fact: alternate, from: mouth.from, hops: mouth.hops }]
        : [mouth];
    });
    return { candidates, parents };
  };
  return {
    collarMaxY,
    byBucket,
    nearbyBuckets,
    isSurfaceMouth,
    connectsToStance,
    hasObservedSolidWallBetween,
    walkShaft,
    isUnsupportedRelayStance,
  };
}

/**
 * Resolves the nearest connected surface-level visited shaft mouth for deep
 * underground footprints (`y <= ref.y - 16`) in `O(B)` across 4x4x4 footprint
 * buckets. Adjacent buckets require a stance step of at most 7.0m in 3D
 * and an observed vertical difference of at most one bucket (four blocks).
 * Surface evidence and neighboring elevations distinguish buried steps from
 * ground collars and isolated upper visits.
 */
function createUpperEntryResolver(
  visited: readonly MinecraftFootprintFact[],
  ref: MinecraftBlockPosition,
  roundDistance: (dist: number) => number,
  readBlocks?: BlockReadSeam
) {
  const { byBucket, walkShaft, isUnsupportedRelayStance } = indexShaftBuckets(visited, ref.y, readBlocks);
  // Radius filtering shares the mouth across a component. Waypoints use the queried point's own chain.
  const cache = new Map<string, VisitedUpperEntry | null>();
  const resolveUpperEntry = (point: MinecraftBlockPosition, includeWaypoints = true): VisitedUpperEntry | undefined => {
    if (ref.y - point.y < MIN_SHAFT_DEPTH) return undefined;
    const { bx, by, bz } = bucketCoordinates(point);
    const startKey = `${bx},${by},${bz}`;
    const cached = cache.get(startKey);
    if (cached === null) return undefined;
    if (cached !== undefined && (!includeWaypoints || cached.position.y - point.y < 32)) {
      return cached;
    }
    const start = byBucket.get(startKey);
    if (start === undefined) return undefined;
    const { candidates, parents } = walkShaft([start]);
    let bestMouth: (typeof candidates)[number] & { readonly dist: number } | undefined;
    for (const mouth of candidates) {
      const { fact, hops } = mouth;
      const dist = Math.hypot(fact.position.x + 0.5 - ref.x, fact.position.z + 0.5 - ref.z);
      if (
        bestMouth === undefined ||
        hops < bestMouth.hops ||
        (hops === bestMouth.hops && (
          dist < bestMouth.dist - 1e-6 ||
          (Math.abs(dist - bestMouth.dist) <= 1e-6 &&
            (fact.position.y > bestMouth.fact.position.y ||
              (fact.position.y === bestMouth.fact.position.y && compareRecentVisits(fact, bestMouth.fact) < 0)))
        ))
      ) {
        bestMouth = { ...mouth, dist };
      }
    }
    const resolved = bestMouth === undefined ? null : Object.freeze({
      position: bestMouth.fact.position,
      horizontalDistance: roundDistance(bestMouth.dist),
    });
    if (!includeWaypoints) {
      for (const key of parents.keys()) cache.set(key, resolved);
    }
    if (resolved === null || bestMouth === undefined) return undefined;
    if (!includeWaypoints || resolved.position.y - point.y < 32) return resolved;

    const waypoints: MinecraftBlockPosition[] = [];
    let lastSelectedY = resolved.position.y;
    for (let bucket = bestMouth.from; bucket !== null && bucket !== start; bucket = parents.get(bucket.key)!) {
      const { minFact, maxFact } = bucket;
      const waypoint = [maxFact.position, minFact.position].find((pos) =>
        pos.y > point.y + 12 && pos.y < resolved.position.y - 12 && lastSelectedY - pos.y >= 24 &&
        !isUnsupportedRelayStance(pos)
      );
      if (waypoint === undefined) continue;
      waypoints.push(waypoint);
      lastSelectedY = waypoint.y;
      if (waypoints.length === 3) break;
    }
    return waypoints.length === 0 ? resolved : Object.freeze({ ...resolved, waypoints: Object.freeze(waypoints) });
  };
  return { resolveUpperEntry, isUnsupportedRelayStance };
}

function oldestVisitedPosition(visited: readonly MinecraftFootprintFact[]): MinecraftBlockPosition {
  return visited.reduce((oldest, entry) => {
    const order = entry.visitedAt - oldest.visitedAt || compareCoordinates(entry, oldest);
    return order < 0 ? entry : oldest;
  }).position;
}

/**
 * Estimates the surface collar elevation when no explicit anchor is supplied.
 * Rolling bucket eviction can leave the oldest retained visit underground, so
 * fall back to the upper-quartile per-column max elevation whenever it is higher.
 */
function resolveSurfaceReferenceY(
  visited: readonly MinecraftFootprintFact[],
  reference: MinecraftBlockPosition,
  hasExplicitAnchor: boolean
): number {
  if (hasExplicitAnchor) return reference.y;
  const colMax = new Map<string, number>();
  for (const { position } of visited) {
    const { bx, bz } = bucketCoordinates(position);
    const key = `${bx},${bz}`;
    const prev = colMax.get(key);
    if (prev === undefined || position.y > prev) colMax.set(key, position.y);
  }
  const elevations = [...colMax.values()].sort((a, b) => a - b);
  if (elevations.length === 0) return reference.y;
  const p75 = elevations[Math.floor((elevations.length - 1) * 0.75)]!;
  return Math.max(reference.y, p75);
}

/**
 * Finds the closest Overworld surface mouth in the current footprint component.
 * Connectivity is based on retained stances. Returns `null` outside `overworld`
 * because the Nether and End have no Overworld surface collar.
 */
export function resolveConnectedSurfaceExit(
  entries: readonly MinecraftFootprintFact[],
  options: {
    readonly dimension: string;
    readonly currentPosition: MinecraftBlockPosition;
    readonly anchor?: MinecraftBlockPosition | null;
    readonly readBlocks?: BlockReadSeam;
  }
): VisitedCorridorExit | null {
  if (options.dimension !== "overworld") return null;
  const visited = entries.filter((entry) => entry.dimension === options.dimension);
  if (visited.length === 0) return null;
  const reference = options.anchor ?? oldestVisitedPosition(visited);
  const surfaceY = resolveSurfaceReferenceY(visited, reference, options.anchor != null);
  const current = options.currentPosition;
  if (surfaceY - current.y < MIN_CORRIDOR_EXIT_DEPTH) return null;

  const { byBucket, nearbyBuckets, isSurfaceMouth, connectsToStance, walkShaft } = indexShaftBuckets(visited, surfaceY, options.readBlocks);
  const bucket = bucketCoordinates(current);
  const exact = byBucket.get(`${bucket.bx},${bucket.by},${bucket.bz}`);
  const seeds = exact === undefined
    ? [...nearbyBuckets(bucket)].filter((neighbor) => connectsToStance(neighbor, current))
    : [exact];
  if (seeds.some((seed) => isSurfaceMouth(seed, seed.minFact))) return null;

  let best: { fact: MinecraftFootprintFact; hops: number; distance: number } | null = null;
  for (const { fact, hops } of walkShaft(seeds).candidates) {
    const distance = Math.hypot(fact.position.x - current.x, fact.position.z - current.z);
    if (
      best === null ||
      hops < best.hops ||
      (hops === best.hops && (
        distance < best.distance ||
        (distance === best.distance && (
          fact.position.y > best.fact.position.y ||
          (fact.position.y === best.fact.position.y && compareRecentVisits(fact, best.fact) < 0)
        ))
      ))
    ) {
      best = { fact, hops, distance };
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

const FALLBACK_SHAFT_SEED_HORIZONTAL = 24;
const FALLBACK_SHAFT_SEED_VERTICAL = 12;
const ASCEND_FALLBACK_SHAFT_SEED_HORIZONTAL = 8;
const ASCEND_FALLBACK_SHAFT_SEED_VERTICAL = 6;
const MAX_FALLBACK_SHAFT_SEEDS = 6;

/** Returns visited relay stances along a shaft component connecting the two elevations. */
export function resolveConnectedShaftWaypoints(
  entries: readonly MinecraftFootprintFact[],
  options: {
    readonly dimension: string;
    readonly from: MinecraftRouteVec3;
    readonly to: MinecraftRouteVec3;
    readonly maxVerticalStep?: number;
    readonly collarDescentStep?: number;
    readonly anchor?: MinecraftBlockPosition | null;
    readonly readBlocks?: BlockReadSeam;
  }
): readonly MinecraftRouteVec3[] {
  const { from, to } = options;
  const maxStep = options.maxVerticalStep ?? 16;
  const throatStep =
    options.collarDescentStep !== undefined &&
    Number.isFinite(options.collarDescentStep) &&
    options.collarDescentStep > 0
      ? Math.min(maxStep, options.collarDescentStep)
      : maxStep;
  if (Math.abs(to.y - from.y) < MIN_SHAFT_DEPTH || !Number.isFinite(maxStep) || maxStep <= 0) return [];
  const visited = entries.filter(({ dimension }) => dimension === options.dimension);
  if (visited.length === 0) return [];
  const descending = to.y < from.y;
  const [shallow, deep] = descending ? [from, to] : [to, from];
  const reference = options.anchor ?? oldestVisitedPosition(visited);
  const surfaceY = resolveSurfaceReferenceY(visited, reference, options.anchor != null);
  const {
    collarMaxY,
    byBucket,
    connectsToStance,
    hasObservedSolidWallBetween,
    walkShaft,
    isUnsupportedRelayStance,
  } = indexShaftBuckets(visited, surfaceY, options.readBlocks);
  const center = ({ x, y, z }: MinecraftBlockPosition) => ({ x: x + 0.5, y, z: z + 0.5 });
  const cell = ({ x, y, z }: MinecraftRouteVec3) => ({
    x: Math.floor(x), y: Math.ceil(y - 1e-6), z: Math.floor(z),
  });
  const nearby = (point: MinecraftRouteVec3, bucket: IndexedBucket) =>
    [bucket.minFact, bucket.maxFact].filter(({ position }) => stanceDistance(center(position), point) <= MAX_SHAFT_STEP_DISTANCE);
  const deepCell = cell(deep);
  let usedFallbackSeed = false;
  let seeds = [...byBucket.values()].flatMap((bucket) => {
    const stances = nearby(deep, bucket);
    if (stances.length === 0 || !connectsToStance(bucket, deepCell)) return [];
    return [{ bucket, distance: Math.min(...stances.map(({ position }) => stanceDistance(center(position), deep))) }];
  }).sort((a, b) => a.distance - b.distance);
  if (seeds.length === 0) {
    // Allow reconnecting to a nearby open shaft when the deep endpoint is an
    // observed ore/spawner offset from visited cells or a single fallen block
    // blocks the immediate start cell. Never cross an observed solid rock wall
    // to pull an unrelated neighboring shaft, and keep ascending start recovery
    // local to the body's current cavity.
    const maxHorizontal = descending ? FALLBACK_SHAFT_SEED_HORIZONTAL : ASCEND_FALLBACK_SHAFT_SEED_HORIZONTAL;
    const maxVertical = descending ? FALLBACK_SHAFT_SEED_VERTICAL : ASCEND_FALLBACK_SHAFT_SEED_VERTICAL;
    seeds = [...byBucket.values()].flatMap((bucket) => {
      const open = [bucket.minFact, bucket.maxFact].filter(({ position }) =>
        Math.abs(position.y - deep.y) <= maxVertical &&
        Math.hypot(position.x + 0.5 - deep.x, position.z + 0.5 - deep.z) <= maxHorizontal &&
        !isUnsupportedRelayStance(position) &&
        !hasObservedSolidWallBetween(position, deepCell)
      );
      if (open.length === 0) return [];
      return [{ bucket, distance: Math.min(...open.map(({ position }) => stanceDistance(center(position), deep))) }];
    }).sort((a, b) => a.distance - b.distance).slice(0, MAX_FALLBACK_SHAFT_SEEDS);
    usedFallbackSeed = seeds.length > 0;
  }
  if (seeds.length === 0) return [];
  const exactSeeds = seeds.filter(({ distance }) => distance <= 1e-6);
  const crossesCollar = shallow.y > collarMaxY;
  const { candidates, parents } = walkShaft(
    (exactSeeds.length > 0 ? exactSeeds : seeds).map(({ bucket }) => bucket),
    crossesCollar
  );
  const exits = crossesCollar ? candidates : [...byBucket.values()].flatMap((bucket) => {
    if (!parents.has(bucket.key) || !connectsToStance(bucket, cell(shallow))) return [];
    return nearby(shallow, bucket).map((fact) => ({ fact, from: parents.get(bucket.key)! }));
  });
  exits.sort((a, b) => {
    const left = center(a.fact.position);
    const right = center(b.fact.position);
    return Math.hypot(left.x - shallow.x, left.z - shallow.z) - Math.hypot(right.x - shallow.x, right.z - shallow.z) ||
      Math.abs(left.y - shallow.y) - Math.abs(right.y - shallow.y) || compareCoordinates(a.fact, b.fact);
  });
  const exit = exits[0];
  if (exit === undefined) return [];

  const awayFromEndpoints = (point: MinecraftRouteVec3) =>
    stanceDistance(point, shallow) > 4 && stanceDistance(point, deep) > 4;
  const waypoints: MinecraftRouteVec3[] = [];
  const mouth = center(exit.fact.position);
  if (crossesCollar && awayFromEndpoints(mouth)) waypoints.push(Object.freeze(mouth));
  const stances: MinecraftRouteVec3[] = [];
  if (!crossesCollar && mouth.y < shallow.y && mouth.y > deep.y && awayFromEndpoints(mouth) &&
    !isUnsupportedRelayStance(exit.fact.position)) {
    stances.push(mouth);
  }
  let lastY = Math.min(shallow.y, mouth.y);
  let deepRelay: MinecraftRouteVec3 | undefined;
  for (let bucket = exit.from; bucket !== null; bucket = parents.get(bucket.key)!) {
    const { minFact, maxFact } = bucket;
    const isSeedBucket = parents.get(bucket.key) === null;
    for (const fact of [maxFact, minFact]) {
      const point = center(fact.position);
      if (isUnsupportedRelayStance(fact.position)) continue;
      if (isSeedBucket && usedFallbackSeed && awayFromEndpoints(point) &&
        point.y <= lastY &&
        Math.abs(point.y - deep.y) <= FALLBACK_SHAFT_SEED_VERTICAL &&
        (deepRelay === undefined || stanceDistance(point, deep) < stanceDistance(deepRelay, deep))) {
        deepRelay = point;
      }
      if (point.y >= lastY || point.y <= deep.y || !awayFromEndpoints(point)) continue;
      stances.push(point);
      lastY = point.y;
    }
  }
  lastY = waypoints[0]?.y ?? shallow.y;
  let needThroatStep = descending && crossesCollar && throatStep < maxStep;
  for (let i = 0; i < stances.length && lastY - deep.y > maxStep; i += 1) {
    const stepLimit = needThroatStep ? throatStep : maxStep;
    while (i + 1 < stances.length && lastY - stances[i + 1]!.y <= stepLimit) i += 1;
    const point = stances[i]!;
    waypoints.push(Object.freeze(point));
    lastY = point.y;
    needThroatStep = false;
  }
  const relay = deepRelay;
  if (
    relay !== undefined &&
    (waypoints.length === 0 || relay.y <= waypoints.at(-1)!.y) &&
    !waypoints.some((w) => stanceDistance(w, relay) <= 2)
  ) {
    waypoints.push(Object.freeze(relay));
  }
  return Object.freeze(descending ? waypoints : waypoints.reverse());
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
    readonly shaftProximity?: MinecraftBlockPosition | null;
    readonly maxBearings?: number;
    readonly readBlocks?: BlockReadSeam;
  }
): VisitedExtent | null {
  const visited = entries.filter((entry) => entry.dimension === options.dimension);
  if (visited.length === 0) return null;
  const reference = options.anchor ?? oldestVisitedPosition(visited);
  const surfaceY = resolveSurfaceReferenceY(visited, reference, options.anchor != null);
  const proximity = options.shaftProximity ?? reference;

  let deepest = visited[0]!;
  let { x: minX, y: minY, z: minZ } = deepest.position;
  let { x: maxX, y: maxY, z: maxZ } = deepest.position;
  let maxRadius = 0;
  const buckets = new Set<string>();
  const byBearing = new Map<string, { distanceSquared: number; entry: MinecraftFootprintFact }>();
  for (const entry of visited) {
    const { x, y, z } = entry.position;
    buckets.add(bucketKey(entry.dimension, x, y, z));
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
  let deepestEntry: VisitedUpperEntry | undefined;
  let connectedShaft: { readonly deepest: MinecraftFootprintFact; readonly entry: VisitedUpperEntry } | undefined;
  if (surfaceY - deepest.position.y >= MIN_SHAFT_DEPTH) {
    const { resolveUpperEntry, isUnsupportedRelayStance } = createUpperEntryResolver(
      visited,
      { x: proximity.x + 0.5, y: surfaceY, z: proximity.z + 0.5 },
      Math.round,
      options.readBlocks
    );
    deepestEntry = resolveUpperEntry(deepest.position);
    if (deepestEntry === undefined || isUnsupportedRelayStance(deepest.position)) {
      // Keep the historical deepest visit and report the deepest supported stance
      // with a connected surface mouth, preferring closer shafts on ties.
      const deepCandidates = visited
        .filter((entry) => surfaceY - entry.position.y >= MIN_SHAFT_DEPTH)
        .sort((a, b) =>
          a.position.y - b.position.y ||
          Math.hypot(a.position.x - proximity.x, a.position.z - proximity.z) -
            Math.hypot(b.position.x - proximity.x, b.position.z - proximity.z) ||
          compareRecentVisits(a, b)
        );
      const checkedBuckets = new Set<string>();
      for (const candidate of deepCandidates) {
        const { bx, by, bz } = bucketCoordinates(candidate.position);
        const key = `${bx},${by},${bz}`;
        if (checkedBuckets.has(key) || isUnsupportedRelayStance(candidate.position)) continue;
        checkedBuckets.add(key);
        const resolved = resolveUpperEntry(candidate.position);
        if (resolved !== undefined) {
          connectedShaft = Object.freeze({ deepest: candidate, entry: resolved });
          break;
        }
      }
    }
  }
  return {
    bucketCount: buckets.size, minX, maxX, minY, maxY, minZ, maxZ,
    spanX: maxX - minX, spanZ: maxZ - minZ, deepest,
    ...(connectedShaft === undefined ? {} : { connectedShaft }),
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
  const { minX, maxX, minY, maxY, minZ, maxZ, reference, deepest, connectedShaft, deepestEntry, maxRadius, farthestByBearing } = summary;
  const coords = ({ x, y, z }: MinecraftBlockPosition) => `(${x},${y},${z})`;
  const bounds = `visited extent: x=${minX}..${maxX} z=${minZ}..${maxZ} y=${minY}..${maxY}`;
  const origin = `from ${coords(reference)}`;
  const activeEntry = deepestEntry ?? connectedShaft?.entry;
  const waypoints = activeEntry?.waypoints ?? [];
  const via = waypoints.length === 0 ? "" : ` via ${waypoints.map((point) => `@${coords(point)}`).join(", ")}`;
  const entryClause =
    deepestEntry !== undefined
      ? `, entry @${coords(deepestEntry.position)} ${deepestEntry.horizontalDistance}m${via}`
      : connectedShaft !== undefined
        ? `; connected shaft y=${connectedShaft.deepest.position.y} @${coords(connectedShaft.deepest.position)}, entry @${coords(connectedShaft.entry.position)} ${connectedShaft.entry.horizontalDistance}m${via}`
        : "";
  const suffix = `; deepest y=${minY} @${coords(deepest.position)}${entryClause})`;
  if (farthestByBearing.length === 0) return `${bounds} (${maxRadius}m radius ${origin}${suffix}`;

  const prefix = `${bounds} (max ${maxRadius}m ${origin}; farthest `;
  const labels = farthestByBearing.map(({ bearing, distance }) => `${bearing} ${distance}m`);
  const maxChars = waypoints.length > 0 ? 340 : activeEntry === undefined ? 260 : 300;
  let length = prefix.length + labels.join(", ").length + suffix.length;
  for (const [index, { entry }] of farthestByBearing.entries()) {
    const position = ` @${coords(entry.position)}`;
    // Long world coordinates can fill the usual budget before the two farthest destinations fit.
    const limit = index < 2 ? 512 : maxChars;
    if (length + position.length <= limit) {
      labels[index] += position;
      length += position.length;
    }
  }
  return prefix + labels.join(", ") + suffix;
}

export function formatVisitedCoverageGaps(
  footprints: readonly MinecraftFootprintFact[],
  options: {
    readonly dimension: string;
    readonly reference?: MinecraftBlockPosition;
    readonly maxBearings?: number;
  }
): string | null {
  const visited = footprints.filter((entry) => entry.dimension === options.dimension);
  if (visited.length === 0) return null;
  let reference = options.reference;
  if (reference === undefined) {
    let earliest = visited[0]!;
    for (const entry of visited) {
      if (
        entry.visitedAt < earliest.visitedAt ||
        (entry.visitedAt === earliest.visitedAt && compareCoordinates(entry, earliest) < 0)
      ) {
        earliest = entry;
      }
    }
    reference = earliest.position;
  }

  let maxRadius = 0;
  const byBearing = new Map<string, { distanceSquared: number; entry: MinecraftFootprintFact }>();
  for (const entry of visited) {
    const dx = entry.position.x - reference.x;
    const dz = entry.position.z - reference.z;
    maxRadius = Math.max(maxRadius, Math.hypot(dx, dz));
    const distanceSquared = dx * dx + dz * dz;
    if (distanceSquared < BUCKET_SIZE ** 2) continue;
    const bearing = compassLabelFromBearing(Math.atan2(-dx, -dz))!;
    const previous = byBearing.get(bearing);
    if (
      previous === undefined ||
      distanceSquared > previous.distanceSquared ||
      (distanceSquared === previous.distanceSquared && compareRecentVisits(entry, previous.entry) < 0)
    ) {
      byBearing.set(bearing, { distanceSquared, entry });
    }
  }

  const roundedMax = Math.round(maxRadius);
  if (roundedMax < MIN_COVERAGE_GAP_RADIUS) return null;
  const shownFarthest = new Set(
    [...byBearing]
      .sort(([, a], [, b]) => b.distanceSquared - a.distanceSquared || compareRecentVisits(a.entry, b.entry))
      .slice(0, Math.max(0, options.maxBearings ?? 4))
      .map(([bearing]) => bearing)
  );
  const shortThreshold = Math.max(MIN_SHORT_BEARING_THRESHOLD, Math.floor(maxRadius * COVERAGE_GAP_RATIO));
  const unvisited: string[] = [];
  const short: Array<{ readonly bearing: string; readonly distance: number }> = [];
  for (const bearing of COMPASS_ORDER) {
    if (shownFarthest.has(bearing)) continue;
    const reached = byBearing.get(bearing);
    if (reached === undefined) {
      unvisited.push(bearing);
    } else {
      const distance = Math.round(Math.sqrt(reached.distanceSquared));
      if (distance <= shortThreshold) {
        short.push({ bearing, distance });
      }
    }
  }
  if (unvisited.length === 0 && short.length === 0) return null;
  short.sort((a, b) => a.distance - b.distance);
  const parts: string[] = [];
  if (unvisited.length > 0) {
    parts.push(`${unvisited.join("/")} <${BUCKET_SIZE}m`);
  }
  for (const { bearing, distance } of short) {
    parts.push(`${bearing} <=${distance}m`);
  }
  return `less-visited bearings from (${reference.x},${reference.y},${reference.z}): ${parts.join(", ")}`;
}

const VISIT_COUNT_TIERS = [1000, 500, 250, 100, 50, 25, 10] as const;
const DEFAULT_UNDERGROUND_MAX_Y = 40;
const DEFAULT_DEEP_UNDERGROUND_MAX_Y = 0;
const DEFAULT_MIN_UNDERGROUND_BUCKETS = 4;

function formatStableVisitCount(count: number): string {
  for (const tier of VISIT_COUNT_TIERS) {
    if (count >= tier) return `${tier}+`;
  }
  return String(count);
}

/**
 * Formats an objective, prompt-cache-stable summary of the underground
 * horizontal footprint bounds so the Agent can distinguish surface reach from
 * underground coverage without prescribing destinations or strategy.
 * Overworld-only by default (unless `undergroundMaxY` is explicitly supplied),
 * because `y <= 40` is not underground in `the_nether` or `the_end`.
 */
export function formatUndergroundVisitedSummary(
  footprints: readonly MinecraftFootprintFact[],
  options: {
    readonly dimension: string;
    readonly undergroundMaxY?: number;
    readonly deepMaxY?: number;
    readonly minBuckets?: number;
  }
): string | null {
  if (options.undergroundMaxY === undefined && options.dimension !== "overworld") {
    return null;
  }
  const maxYLimit = options.undergroundMaxY ?? DEFAULT_UNDERGROUND_MAX_Y;
  const deepLimit = options.deepMaxY ?? DEFAULT_DEEP_UNDERGROUND_MAX_Y;
  const minBuckets = Math.max(1, options.minBuckets ?? DEFAULT_MIN_UNDERGROUND_BUCKETS);

  let count = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  let deepCount = 0;
  let deepMinX = Infinity;
  let deepMaxX = -Infinity;
  let deepMinZ = Infinity;
  let deepMaxZ = -Infinity;

  for (const entry of footprints) {
    if (entry.dimension !== options.dimension || entry.position.y > maxYLimit) continue;
    const { x, y, z } = entry.position;
    count += 1;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
    if (y < deepLimit) {
      deepCount += 1;
      if (x < deepMinX) deepMinX = x;
      if (x > deepMaxX) deepMaxX = x;
      if (z < deepMinZ) deepMinZ = z;
      if (z > deepMaxZ) deepMaxZ = z;
    }
  }
  if (count < minBuckets) return null;

  const spanX = maxX - minX;
  const spanZ = maxZ - minZ;
  const visitCount = formatStableVisitCount(count);
  const deepClause =
    deepCount > 0
      ? `; deep y<${deepLimit}: x=${deepMinX}..${deepMaxX} z=${deepMinZ}..${deepMaxZ}, ${deepMaxX - deepMinX}x${deepMaxZ - deepMinZ}m`
      : "";
  return `underground visited (y<=${maxYLimit}): x=${minX}..${maxX} z=${minZ}..${maxZ} y=${minY}..${maxY} (${spanX}x${spanZ}m, ${visitCount} visited${deepClause})`;
}

export function formatVisitedBiomesSummary(
  footprints: readonly MinecraftFootprintFact[],
  options: {
    readonly dimension: string;
    readonly maxBiomes?: number;
  }
): string | null {
  const counts = new Map<string, { count: number; earliest: MinecraftFootprintFact }>();
  for (const entry of footprints) {
    if (entry.dimension !== options.dimension) continue;
    const biome = entry.biome?.trim();
    if (!biome) continue;
    const existing = counts.get(biome);
    if (existing === undefined) {
      counts.set(biome, { count: 1, earliest: entry });
    } else {
      existing.count += 1;
      if (compareEarliestVisits(entry, existing.earliest) < 0) {
        existing.earliest = entry;
      }
    }
  }
  if (counts.size === 0) return null;
  // Use earliest retained visit and coarse counts (>=10) so incremental movement
  // inside already-observed biomes does not bust the cached spatial_memory anchor.
  const ranked = [...counts.entries()]
    .map(([biome, info]) => ({ biome, ...info }))
    .sort((a, b) => b.count - a.count || compareEarliestVisits(a.earliest, b.earliest) || a.biome.localeCompare(b.biome));
  if (ranked.length === 1) {
    const only = ranked[0]!;
    return `observed biomes: ${only.biome} (${formatStableVisitCount(only.count)} visited)`;
  }
  const limit = Math.max(1, options.maxBiomes ?? DEFAULT_MAX_BIOMES);
  const shown = ranked.slice(0, limit).map(({ biome, count, earliest }, index) => {
    const label = formatStableVisitCount(count);
    if (index === 0) return `${biome} (${label})`;
    const { x, y, z } = earliest.position;
    return `${biome} (${label} @(${x},${y},${z}))`;
  });
  const extra = ranked.length - shown.length;
  return `observed biomes: ${shown.join(", ")}${extra > 0 ? `, +${extra} more` : ""}`;
}

export interface MinecraftFootprintLedgerConfig {
  readonly filePath?: string;
  readonly staleAfterMs: number;
  readonly worldIdentity: string;
  readonly worldGeneration: string;
  readonly persistThrottleMs?: number;
}

export interface MinecraftFootprintLedger {
  record(dimension: string, position: MinecraftBlockPosition, visitedAt: number, biome?: string): boolean;
  readAll(nowMs: number): readonly MinecraftFootprintFact[];
  flush(): void;
}

interface StoredStance {
  readonly dimension: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly visitedAt: number;
  readonly persistedFromPriorRun: boolean;
  readonly biome?: string;
}

interface StoredBucket {
  readonly min: StoredStance;
  readonly max: StoredStance;
}

function sameStancePosition(a: StoredStance, b: StoredStance): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z;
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
    readonly biome?: string;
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
          const existing = buckets.get(key);
          if (existing === undefined && buckets.size >= MAX_FOOTPRINT_BUCKETS) continue;
          const biome =
            typeof item.biome === "string" && item.biome.trim().length > 0
              ? item.biome.trim()
              : undefined;
          const stance: StoredStance = {
            dimension: item.dimension,
            x: item.x,
            y: item.y,
            z: item.z,
            visitedAt: item.visitedAt,
            persistedFromPriorRun: true,
            ...(biome === undefined ? {} : { biome }),
          };
          const min = existing === undefined || stance.y < existing.min.y ||
            (stance.y === existing.min.y && stance.visitedAt > existing.min.visitedAt)
            ? stance : existing.min;
          const max = existing === undefined || stance.y > existing.max.y ||
            (stance.y === existing.max.y && stance.visitedAt > existing.max.visitedAt)
            ? stance : existing.max;
          buckets.set(key, { min, max });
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
      buckets: [...buckets.values()]
        .flatMap(({ min, max }) =>
          sameStancePosition(min, max) && min.visitedAt === max.visitedAt ? [min] : [min, max]
        )
        .map(({ dimension, x, y, z, visitedAt, biome }) => ({
          dimension,
          x,
          y,
          z,
          visitedAt,
          ...(biome === undefined ? {} : { biome }),
        })),
    };
    return JSON.stringify(payload);
  });

  return Object.freeze({
    record(
      dimension: string,
      position: MinecraftBlockPosition,
      visitedAt: number,
      biome?: string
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
      const normalizedBiome =
        typeof biome === "string" && biome.trim().length > 0 ? biome.trim() : undefined;
      const key = bucketKey(dimension, x, y, z);
      const existing = buckets.get(key);
      const stance: StoredStance = {
        dimension,
        x,
        y,
        z,
        visitedAt,
        persistedFromPriorRun: false,
        ...(normalizedBiome === undefined ? {} : { biome: normalizedBiome }),
      };
      if (existing !== undefined) {
        const throttled = (previous: StoredStance) =>
          !previous.persistedFromPriorRun &&
          sameStancePosition(previous, stance) &&
          (normalizedBiome === undefined || previous.biome === normalizedBiome) &&
          visitedAt - previous.visitedAt < persistThrottleMs;
        const mergeBiome = (previous: StoredStance): StoredStance =>
          sameStancePosition(previous, stance) && normalizedBiome === undefined && previous.biome !== undefined
            ? { ...stance, biome: previous.biome }
            : stance;
        const min = y < existing.min.y || (y === existing.min.y && !throttled(existing.min))
          ? mergeBiome(existing.min) : existing.min;
        const max = y > existing.max.y || (y === existing.max.y && !throttled(existing.max))
          ? mergeBiome(existing.max) : existing.max;
        if (min === existing.min && max === existing.max) return false;
        // Refresh insertion order so active bases and shafts are evicted last (LRU).
        buckets.delete(key);
        buckets.set(key, { min, max });
      } else {
        if (buckets.size >= MAX_FOOTPRINT_BUCKETS) {
          // Evict least-recently-used entry (Map preserves insertion order).
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) {
            buckets.delete(oldestKey);
          }
        }
        buckets.set(key, { min: stance, max: stance });
      }
      const schedule = persistThrottleMs === 0 || visitedAt - lastPersistAt >= persistThrottleMs;
      if (schedule) lastPersistAt = visitedAt;
      writer.markDirty(schedule);
      return true;
    },

    readAll(nowMs: number): readonly MinecraftFootprintFact[] {
      return Object.freeze(
        [...buckets.values()]
          .flatMap(({ min, max }) => sameStancePosition(min, max) ? [min] : [min, max])
          .map((entry) =>
            Object.freeze({
              dimension: entry.dimension,
              position: Object.freeze({ x: entry.x, y: entry.y, z: entry.z }),
              visitedAt: entry.visitedAt,
              stale: entry.persistedFromPriorRun || nowMs - entry.visitedAt > staleAfterMs,
              fromPriorSession: entry.persistedFromPriorRun,
              ...(entry.biome === undefined ? {} : { biome: entry.biome }),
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
  readBlocks: BlockReadSeam | undefined,
  disqualifiedSupport?: (block: string) => boolean
): readonly MinecraftFootprintSurfaceState[] {
  if (readBlocks === undefined || positions.length === 0) {
    return positions.map(() => "unloaded");
  }
  const probeCoords = new Map<string, MinecraftBlockPosition>();
  const probeKeys = positions.map(({ x, y, z }) => [y - 1, y, y + 1].map((height) => {
    const key = `${x},${height},${z}`;
    if (!probeCoords.has(key)) probeCoords.set(key, { x, y: height, z });
    return key;
  }));
  const pending = [...probeCoords];
  const observedFacts = new Map<string, ReturnType<BlockReadSeam>["facts"][number]>();
  for (let offset = 0; offset < pending.length; offset += 32) {
    const chunk = pending.slice(offset, offset + 32);
    const facts = readBlocks(chunk.map(([, pos]) => pos)).facts;
    for (const [index, fact] of facts.entries()) {
      observedFacts.set(chunk[index]![0], fact);
    }
  }
  const states: MinecraftFootprintSurfaceState[] = [];
  for (const keys of probeKeys) {
    const [floor, feet, head] = keys.map((key) => observedFacts.get(key));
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
      disqualifiedSupport?.(floor.block) === true ||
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

interface VisitedDeck {
  readonly nearest: MinecraftFootprintFact;
  readonly minY: number;
  readonly maxY: number;
  readonly bucketCount: number;
  readonly spanX: number;
  readonly spanZ: number;
  readonly access?: MinecraftBlockPosition;
}

const MAX_DECK_MERGE_STEP_Y = 2;
const MAX_DECK_FLOOR_OFFSET_Y = 2;
const MIN_DECK_ELEVATION_SEPARATION = 6;

/** Summarizes nearby visited elevation bands from measured stances. */
export function summarizeVisitedDecks(
  footprints: readonly MinecraftFootprintFact[],
  options: {
    readonly dimension: string;
    readonly center?: MinecraftBlockPosition;
    readonly readBlocks?: BlockReadSeam;
  }
): readonly VisitedDeck[] {
  const visited = footprints.filter(({ dimension }) => dimension === options.dimension);
  const latest = options.center === undefined
    ? visited.reduce<MinecraftFootprintFact | undefined>((recent, fact) =>
        recent === undefined || compareRecentVisits(fact, recent) < 0 ? fact : recent, undefined)
    : undefined;
  const center = options.center ?? latest?.position;
  if (center === undefined) return [];

  const local = visited.filter(({ position: { x, z } }) => Math.hypot(x - center.x, z - center.z) <= 160);
  const states = classifySurfaceStates(
    local.map(({ position }) => position),
    options.readBlocks === undefined ? undefined : cachedBlockReads(options.readBlocks),
  );
  type DeckBucket = ReturnType<typeof bucketCoordinates> & {
    facts: MinecraftFootprintFact[];
    medianY: number;
  };
  const buckets = new Map<string, DeckBucket>();
  for (const [index, fact] of local.entries()) {
    if (states[index] === "blocked" || states[index] === "flooded") continue;
    const coords = bucketCoordinates(fact.position);
    const key = `${coords.bx},${coords.by},${coords.bz}`;
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, { ...coords, facts: [fact], medianY: 0 });
    else bucket.facts.push(fact);
  }

  function medianElevation(ys: number[]): number {
    ys.sort((a, b) => a - b);
    const middle = ys.length / 2;
    return (ys[Math.floor(middle)]! + ys[Math.ceil(middle) - 1]!) / 2;
  }
  for (const bucket of buckets.values()) {
    bucket.medianY = medianElevation(bucket.facts.map(({ position }) => position.y));
  }
  const seeds = Array.from(buckets.values(), (bucket) => {
    let horizontalSupport = 0;
    for (const neighbor of neighboringBuckets(buckets, bucket)) {
      if ((neighbor.bx !== bucket.bx || neighbor.bz !== bucket.bz) && neighbor.medianY === bucket.medianY) {
        horizontalSupport += 1;
      }
    }
    const distance = Math.min(...bucket.facts.map(({ position }) => stanceDistance(position, center)));
    return { bucket, horizontalSupport, distance };
  }).sort((a, b) => b.horizontalSupport - a.horizontalSupport ||
    b.bucket.facts.length - a.bucket.facts.length || a.distance - b.distance ||
    a.bucket.bx - b.bucket.bx || a.bucket.by - b.bucket.by || a.bucket.bz - b.bucket.bz);
  const grouped = new Set<DeckBucket>();
  const components = seeds.flatMap(({ bucket: seed }) => {
    if (grouped.has(seed)) return [];
    const seedY = seed.medianY;
    const queue = [seed];
    grouped.add(seed);
    for (let head = 0; head < queue.length; head += 1) {
      const bucket = queue[head]!;
      for (const neighbor of neighboringBuckets(buckets, bucket)) {
        if (grouped.has(neighbor) || Math.abs(neighbor.medianY - seedY) > MAX_DECK_FLOOR_OFFSET_Y ||
          !bucket.facts.some(({ position: a }) =>
            neighbor.facts.some(({ position: b }) => Math.abs(a.y - b.y) <= MAX_DECK_MERGE_STEP_Y))) continue;
        grouped.add(neighbor);
        queue.push(neighbor);
      }
    }
    if (queue.length < 4) return [];
    const facts = queue.flatMap((bucket) => bucket.facts)
      .filter(({ position }) => Math.abs(position.y - seedY) <= MAX_DECK_FLOOR_OFFSET_Y)
      .sort((a, b) => stanceDistance(a.position, center) - stanceDistance(b.position, center) || compareRecentVisits(a, b));
    const nearest = facts[0]!;
    const ys = facts.map(({ position }) => position.y);
    const xs = facts.map(({ position }) => position.x);
    const zs = facts.map(({ position }) => position.z);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    return [{
      facts,
      // A few retained stair stances should not pull two six-meter floors together.
      elevation: medianElevation(ys),
      summary: {
        nearest,
        minY,
        maxY,
        bucketCount: queue.length,
        spanX: Math.max(...xs) - Math.min(...xs),
        spanZ: Math.max(...zs) - Math.min(...zs),
      },
    }];
  });
  if (components.length < 2) return [];
  const elevations = components.map(({ elevation }) => elevation);
  const lowest = Math.min(...elevations);
  const highest = Math.max(...elevations);
  if (highest - lowest < MIN_DECK_ELEVATION_SEPARATION) return [];
  components.sort((a, b) =>
    stanceDistance(a.summary.nearest.position, center) - stanceDistance(b.summary.nearest.position, center) ||
    compareRecentVisits(a.summary.nearest, b.summary.nearest));
  const decks: typeof components = [];
  for (const deck of components) {
    if (Math.max(deck.elevation - lowest, highest - deck.elevation) < MIN_DECK_ELEVATION_SEPARATION ||
      decks.some((other) => Math.abs(other.elevation - deck.elevation) < MIN_DECK_ELEVATION_SEPARATION)) continue;
    decks.push(deck);
    if (decks.length === 3) break;
  }

  const selectedFacts = new Map(decks.flatMap((deck) => deck.facts.map((fact) => [fact, deck] as const)));
  function* nearbyFacts(position: MinecraftBlockPosition, horizontalLimit: number, verticalLimit: number) {
    const radius = Math.ceil(Math.max(horizontalLimit, verticalLimit) / BUCKET_SIZE);
    for (const bucket of neighboringBuckets(buckets, bucketCoordinates(position), radius)) {
      for (const fact of bucket.facts) {
        const peer = fact.position;
        const dy = Math.abs(position.y - peer.y);
        if (dy > verticalLimit) continue;
        const horizontal = Math.hypot(position.x - peer.x, position.z - peer.z);
        if (horizontal <= horizontalLimit) yield { fact, horizontal, dy };
      }
    }
  }

  return decks.map((deck) => {
    const connectors = new Set<MinecraftFootprintFact>();
    for (const other of decks) {
      if (other === deck) continue;
      const [lower, upper] = deck.elevation < other.elevation ? [deck, other] : [other, deck];
      const between = ({ position: { y } }: MinecraftFootprintFact) =>
        lower.summary.maxY < y && y < upper.summary.minY;
      const reached = new Set<MinecraftFootprintFact>();
      const queue: MinecraftFootprintFact[] = [];
      // Walk back from the peer deck through the stances excluded from both bands.
      for (const { position } of other.facts) {
        for (const { fact } of nearbyFacts(position, 12, 4)) {
          if (!between(fact) || reached.has(fact)) continue;
          reached.add(fact);
          queue.push(fact);
        }
      }
      for (let head = 0; head < queue.length; head += 1) {
        const connector = queue[head]!;
        connectors.add(connector);
        for (const { fact } of nearbyFacts(connector.position, 12, MAX_DECK_MERGE_STEP_Y)) {
          if (!between(fact) || reached.has(fact)) continue;
          reached.add(fact);
          queue.push(fact);
        }
      }
    }
    let connectorAccess: MinecraftBlockPosition | undefined;
    let directAccess: MinecraftBlockPosition | undefined;
    let bestConnectorGap = Infinity;
    let bestDirectGap = Infinity;
    for (const { position } of deck.facts) {
      for (const { fact, horizontal, dy } of nearbyFacts(position, 12, 9)) {
        const gap = Math.hypot(horizontal, dy);
        if (dy <= 4 && horizontal <= 6 && connectors.has(fact) && gap < bestConnectorGap) {
          connectorAccess = position;
          bestConnectorGap = gap;
        }
        const other = selectedFacts.get(fact);
        if (other !== undefined && other !== deck && gap < bestDirectGap) {
          directAccess = position;
          bestDirectGap = gap;
        }
      }
    }
    let access = connectorAccess ?? directAccess;
    if (access === undefined && deck.summary.minY < deck.summary.maxY) {
      const other = decks.find((candidate) => candidate !== deck)!;
      const y = other.elevation > deck.elevation ? deck.summary.maxY : deck.summary.minY;
      access = deck.facts.find(({ position }) => position.y === y)?.position;
    }
    return { ...deck.summary, ...(access === undefined ? {} : { access }) };
  });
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
  const readBlocks = options.readBlocks === undefined ? undefined : cachedBlockReads(options.readBlocks);
  const { resolveUpperEntry } = createUpperEntryResolver(dimEntries, options.center, round1, readBlocks);

  const candidates = dimEntries
    .map((entry) => {
      const dx = entry.position.x + 0.5 - options.center.x;
      const dy = entry.position.y - options.center.y;
      const dz = entry.position.z + 0.5 - options.center.z;
      const horizontalDistance = Math.hypot(dx, dz);
      const distance3d = Math.hypot(dx, dy, dz);
      const upperEntry = resolveUpperEntry(entry.position, false);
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
    readBlocks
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
      const upperEntry = resolveUpperEntry(item.entry.position);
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
          ...(upperEntry === undefined ? {} : { upperEntry }),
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
  const readBlocks = options.readBlocks === undefined ? undefined : cachedBlockReads(options.readBlocks);
  const states = classifySurfaceStates(
    slice.map((item) => item.entry.position),
    readBlocks
  );
  const frontiers = checkAdjacentUnknown(
    slice.map((item) => item.entry.position),
    bearing,
    readBlocks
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
