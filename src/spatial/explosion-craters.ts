import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { BlockReadSeam } from "./footprints.ts";

export interface ExplosionCraterCoord {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface ExplosionCraterBounds {
  readonly min: ExplosionCraterCoord;
  readonly max: ExplosionCraterCoord;
}

export interface TrackedExplosionCrater {
  readonly id: string;
  readonly dimension: string;
  readonly center: ExplosionCraterCoord;
  readonly bounds: ExplosionCraterBounds;
  readonly rimY: number;
  readonly floorY: number;
  readonly recordedAt: number;
  readonly affectedBlockCount: number;
  /** Exact solid block coordinates destroyed by the blast when pre-explosion world state was observed. */
  readonly destroyedCells?: readonly ExplosionCraterCoord[];
}

export interface RecordExplosionCraterInput {
  readonly dimension: string;
  readonly position: ExplosionCraterCoord;
  readonly radius?: number;
  readonly affectedBlockCount: number;
  readonly affectedBlocks?: readonly ExplosionCraterCoord[];
  /** Observed pre-explosion solid blocks cleared by the blast (excludes already-air offsets). */
  readonly destroyedBlocks?: readonly ExplosionCraterCoord[];
  readonly recordedAt: number;
}

export interface ObservedExplosionCrater {
  readonly crater: TrackedExplosionCrater;
  readonly openCells: number;
  readonly observedFloorY: number;
  readonly observedTopOpenY?: number;
}

export interface ReconcileExplosionCratersOptions {
  /** Optional live actor position for proximity filtering of emitted active craters. */
  readonly actorPosition?: ExplosionCraterCoord;
  /** Maximum horizontal distance from crater bounds when `actorPosition` is provided. Default 32. */
  readonly maxHorizontalDistance?: number;
  /** Maximum vertical distance from crater bounds when `actorPosition` is provided. Default 16. */
  readonly maxVerticalDistance?: number;
}

const DEFAULT_CRATER_REPORT_HORIZONTAL_DISTANCE = 32;
const DEFAULT_CRATER_REPORT_VERTICAL_DISTANCE = 16;

const MAX_CRATERS_PER_DIMENSION = 8;
const MERGE_HORIZONTAL_RADIUS = 5;
const MERGE_VERTICAL_RADIUS = 5;
const MIN_AFFECTED_BLOCK_COUNT = 8;
const MIN_AFFECTED_BLOCKS_LIST = 4;
const MAX_TRACKED_CRATER_CELLS = 256;
const MAX_SCAN_CELLS_PER_CRATER = 512;
const MIN_OBSERVED_CELLS_FOR_RESOLUTION = 6;
const RESOLVED_OPEN_CELL_THRESHOLD = 2;
const MIN_REPORTED_OPEN_CELLS = 3;
const MAX_REPORTED_CRATERS = 3;

const NON_SOLID_CRATER_BLOCKS: ReadonlySet<string> = new Set([
  "air",
  "cave_air",
  "void_air",
  "empty",
  "grass",
  "short_grass",
  "tall_grass",
  "fern",
  "large_fern",
  "dead_bush",
  "dandelion",
  "poppy",
  "torch",
  "wall_torch",
  "water",
  "lava",
  "fire",
  "soul_fire",
  "snow",
]);

export function isOpenCraterBlock(block: string | null): boolean {
  if (block === null) return true;
  const bare = block.startsWith("minecraft:") ? block.slice("minecraft:".length) : block;
  return NON_SOLID_CRATER_BLOCKS.has(bare);
}

function isIntCoord(value: unknown): value is ExplosionCraterCoord {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.x === "number" &&
    Number.isInteger(candidate.x) &&
    typeof candidate.y === "number" &&
    Number.isInteger(candidate.y) &&
    typeof candidate.z === "number" &&
    Number.isInteger(candidate.z)
  );
}

function dedupeCraterCells(
  cells: readonly ExplosionCraterCoord[],
  cap: number
): readonly ExplosionCraterCoord[] {
  const unique: ExplosionCraterCoord[] = [];
  const seen = new Set<string>();
  for (const cell of cells) {
    if (!isIntCoord(cell)) continue;
    const key = `${cell.x},${cell.y},${cell.z}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(Object.freeze({ x: cell.x, y: cell.y, z: cell.z }));
    if (unique.length >= cap) break;
  }
  return Object.freeze(unique);
}

function boundsOfCells(cells: readonly ExplosionCraterCoord[]): ExplosionCraterBounds {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const block of cells) {
    if (block.x < minX) minX = block.x;
    if (block.x > maxX) maxX = block.x;
    if (block.y < minY) minY = block.y;
    if (block.y > maxY) maxY = block.y;
    if (block.z < minZ) minZ = block.z;
    if (block.z > maxZ) maxZ = block.z;
  }
  return {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
  };
}

export function recordExplosionCrater(
  existing: readonly TrackedExplosionCrater[],
  input: RecordExplosionCraterInput
): readonly TrackedExplosionCrater[] {
  if (input.dimension === "unknown") return existing;

  const destroyedCells =
    input.destroyedBlocks === undefined
      ? undefined
      : dedupeCraterCells(input.destroyedBlocks, MAX_TRACKED_CRATER_CELLS);

  if (destroyedCells !== undefined) {
    if (destroyedCells.length < MIN_REPORTED_OPEN_CELLS) {
      return existing;
    }
  } else {
    const listedCount = input.affectedBlocks?.length ?? 0;
    if (input.affectedBlockCount < MIN_AFFECTED_BLOCK_COUNT && listedCount < MIN_AFFECTED_BLOCKS_LIST) {
      return existing;
    }
  }

  let center: ExplosionCraterCoord;
  let nextBounds: ExplosionCraterBounds;
  let rimY: number;
  let floorY: number;
  let recordedAffectedCount: number;

  if (destroyedCells !== undefined) {
    nextBounds = boundsOfCells(destroyedCells);
    rimY = nextBounds.max.y;
    floorY = nextBounds.min.y;
    center = {
      x: Math.round((nextBounds.min.x + nextBounds.max.x) / 2),
      y: Math.round((floorY + rimY) / 2),
      z: Math.round((nextBounds.min.z + nextBounds.max.z) / 2),
    };
    recordedAffectedCount = destroyedCells.length;
  } else {
    center = {
      x: Math.round(input.position.x),
      y: Math.round(input.position.y),
      z: Math.round(input.position.z),
    };
    let minX: number;
    let maxX: number;
    let minY: number;
    let maxY: number;
    let minZ: number;
    let maxZ: number;
    if (input.affectedBlocks !== undefined && input.affectedBlocks.length > 0) {
      const box = boundsOfCells(input.affectedBlocks);
      minX = box.min.x;
      maxX = box.max.x;
      minY = box.min.y;
      maxY = box.max.y;
      minZ = box.min.z;
      maxZ = box.max.z;
    } else {
      const r = Math.min(4, Math.max(2, Math.ceil(input.radius ?? 3)));
      minX = center.x - r;
      maxX = center.x + r;
      minY = center.y - Math.min(3, r);
      maxY = center.y;
      minZ = center.z - r;
      maxZ = center.z + r;
    }
    rimY = Math.max(center.y, maxY);
    floorY = Math.min(center.y - 1, minY);
    nextBounds = {
      min: { x: minX, y: floorY, z: minZ },
      max: { x: maxX, y: rimY, z: maxZ },
    };
    recordedAffectedCount = input.affectedBlockCount;
  }

  const mergeIndex = existing.findIndex(
    (item) =>
      item.dimension === input.dimension &&
      Math.hypot(item.center.x - center.x, item.center.z - center.z) <= MERGE_HORIZONTAL_RADIUS &&
      Math.abs(item.center.y - center.y) <= MERGE_VERTICAL_RADIUS
  );

  const updated: TrackedExplosionCrater[] = [...existing];
  if (mergeIndex >= 0) {
    const prior = updated[mergeIndex]!;
    const mergedCells =
      prior.destroyedCells !== undefined && destroyedCells !== undefined
        ? dedupeCraterCells([...prior.destroyedCells, ...destroyedCells], MAX_TRACKED_CRATER_CELLS)
        : undefined;
    if (mergedCells !== undefined) {
      const mergedBounds = boundsOfCells(mergedCells);
      const mergedRimY = mergedBounds.max.y;
      const mergedFloorY = mergedBounds.min.y;
      updated[mergeIndex] = Object.freeze({
        id: prior.id,
        dimension: prior.dimension,
        center: {
          x: Math.round((mergedBounds.min.x + mergedBounds.max.x) / 2),
          y: Math.round((mergedFloorY + mergedRimY) / 2),
          z: Math.round((mergedBounds.min.z + mergedBounds.max.z) / 2),
        },
        bounds: mergedBounds,
        rimY: mergedRimY,
        floorY: mergedFloorY,
        recordedAt: Math.max(prior.recordedAt, input.recordedAt),
        affectedBlockCount: mergedCells.length,
        destroyedCells: mergedCells,
      });
    } else {
      const mergedRimY = Math.max(prior.rimY, rimY);
      const mergedFloorY = Math.min(prior.floorY, floorY);
      const mergedBounds: ExplosionCraterBounds = {
        min: {
          x: Math.min(prior.bounds.min.x, nextBounds.min.x),
          y: mergedFloorY,
          z: Math.min(prior.bounds.min.z, nextBounds.min.z),
        },
        max: {
          x: Math.max(prior.bounds.max.x, nextBounds.max.x),
          y: mergedRimY,
          z: Math.max(prior.bounds.max.z, nextBounds.max.z),
        },
      };
      updated[mergeIndex] = Object.freeze({
        id: prior.id,
        dimension: prior.dimension,
        center: {
          x: Math.round((mergedBounds.min.x + mergedBounds.max.x) / 2),
          y: Math.round((mergedFloorY + mergedRimY) / 2),
          z: Math.round((mergedBounds.min.z + mergedBounds.max.z) / 2),
        },
        bounds: mergedBounds,
        rimY: mergedRimY,
        floorY: mergedFloorY,
        recordedAt: Math.max(prior.recordedAt, input.recordedAt),
        affectedBlockCount: Math.max(prior.affectedBlockCount, recordedAffectedCount),
      });
    }
  } else {
    updated.push(
      Object.freeze({
        id: `${input.dimension}:${center.x},${center.y},${center.z}`,
        dimension: input.dimension,
        center,
        bounds: nextBounds,
        rimY,
        floorY,
        recordedAt: input.recordedAt,
        affectedBlockCount: recordedAffectedCount,
        ...(destroyedCells === undefined ? {} : { destroyedCells }),
      })
    );
  }

  // Enforce per-dimension cap while preserving craters in other dimensions.
  const inDim = updated
    .filter((item) => item.dimension === input.dimension)
    .sort((a, b) => b.recordedAt - a.recordedAt)
    .slice(0, MAX_CRATERS_PER_DIMENSION);
  const keptIds = new Set(inDim.map((item) => item.id));
  return updated.filter((item) => item.dimension !== input.dimension || keptIds.has(item.id));
}

export function reconcileExplosionCraters(
  craters: readonly TrackedExplosionCrater[],
  dimension: string,
  readBlocks: BlockReadSeam,
  options?: ReconcileExplosionCratersOptions
): {
  readonly retained: readonly TrackedExplosionCrater[];
  readonly active: readonly ObservedExplosionCrater[];
  readonly mutated: boolean;
} {
  const retained: TrackedExplosionCrater[] = [];
  const active: ObservedExplosionCrater[] = [];
  let mutated = false;
  const actorPosition = options?.actorPosition;
  const maxHorizontalDistance =
    options?.maxHorizontalDistance ?? DEFAULT_CRATER_REPORT_HORIZONTAL_DISTANCE;
  const maxVerticalDistance =
    options?.maxVerticalDistance ?? DEFAULT_CRATER_REPORT_VERTICAL_DISTANCE;

  for (const crater of craters) {
    if (crater.dimension !== dimension) {
      retained.push(crater);
      continue;
    }

    const positions: ExplosionCraterCoord[] = [];
    if (crater.destroyedCells !== undefined && crater.destroyedCells.length > 0) {
      for (let i = 0; i < crater.destroyedCells.length && positions.length < MAX_SCAN_CELLS_PER_CRATER; i += 1) {
        positions.push(crater.destroyedCells[i]!);
      }
    } else {
      const scanMaxY = Math.max(crater.floorY, crater.rimY - 1);
      for (let y = crater.floorY; y <= scanMaxY && positions.length < MAX_SCAN_CELLS_PER_CRATER; y += 1) {
        for (let x = crater.bounds.min.x; x <= crater.bounds.max.x && positions.length < MAX_SCAN_CELLS_PER_CRATER; x += 1) {
          for (let z = crater.bounds.min.z; z <= crater.bounds.max.z && positions.length < MAX_SCAN_CELLS_PER_CRATER; z += 1) {
            positions.push({ x, y, z });
          }
        }
      }
    }

    const result = positions.length > 0 ? readBlocks(positions) : { facts: [] };
    let observedCount = 0;
    let openCount = 0;
    let lowestOpenY = Infinity;
    let highestOpenY = -Infinity;
    for (let i = 0; i < result.facts.length; i += 1) {
      const fact = result.facts[i];
      if (fact === undefined || fact.status !== "observed") continue;
      observedCount += 1;
      if (isOpenCraterBlock(fact.block)) {
        openCount += 1;
        const y = positions[i]!.y;
        if (y < lowestOpenY) lowestOpenY = y;
        if (y > highestOpenY) highestOpenY = y;
      }
    }

    const minObservedForResolution =
      crater.destroyedCells !== undefined && crater.destroyedCells.length > 0
        ? Math.min(MIN_OBSERVED_CELLS_FOR_RESOLUTION, positions.length)
        : MIN_OBSERVED_CELLS_FOR_RESOLUTION;
    if (observedCount >= minObservedForResolution && openCount <= RESOLVED_OPEN_CELL_THRESHOLD) {
      mutated = true;
      continue;
    }

    retained.push(crater);
    if (openCount >= MIN_REPORTED_OPEN_CELLS) {
      if (actorPosition !== undefined) {
        const dx = Math.max(crater.bounds.min.x - actorPosition.x, 0, actorPosition.x - crater.bounds.max.x);
        const dy = Math.max(crater.bounds.min.y - actorPosition.y, 0, actorPosition.y - crater.bounds.max.y);
        const dz = Math.max(crater.bounds.min.z - actorPosition.z, 0, actorPosition.z - crater.bounds.max.z);
        if (Math.hypot(dx, dz) > maxHorizontalDistance || dy > maxVerticalDistance) {
          continue;
        }
      }
      active.push({
        crater,
        openCells: openCount,
        observedFloorY: Number.isFinite(lowestOpenY) ? lowestOpenY : crater.floorY,
        ...(Number.isFinite(highestOpenY) ? { observedTopOpenY: highestOpenY } : {}),
      });
    }
  }

  active.sort((a, b) => b.crater.recordedAt - a.crater.recordedAt);
  return { retained, active, mutated };
}

export function formatExplosionCratersObservation(
  dimension: string,
  active: readonly ObservedExplosionCrater[]
): string | null {
  if (active.length === 0) return null;
  const shown = active.slice(0, MAX_REPORTED_CRATERS).map(({ crater, openCells, observedFloorY, observedTopOpenY }) => {
    const { center, bounds, rimY } = crater;
    const minY = Math.min(bounds.min.y, observedFloorY);
    const maxY = rimY + 1;
    const topPart =
      observedTopOpenY !== undefined && observedTopOpenY > observedFloorY
        ? `, openY=${observedFloorY}..${observedTopOpenY}`
        : "";
    return `@(${center.x},${center.y},${center.z}) (~${openCells} open cells below rim y=${rimY}, floor y=${observedFloorY}, siteBounds min=(${bounds.min.x},${minY},${bounds.min.z}) max=(${bounds.max.x},${maxY},${bounds.max.z})${topPart})`;
  });
  const extra = active.length > MAX_REPORTED_CRATERS ? ` (+${active.length - MAX_REPORTED_CRATERS} more)` : "";
  return `Observed unrepaired explosion crater(s) (${dimension}): ${active.length} crater(s) — ${shown.join("; ")}${extra}`;
}

export function loadExplosionCraters(filePath: string): readonly TrackedExplosionCrater[] {
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    const parsed: TrackedExplosionCrater[] = [];
    for (const item of raw) {
      if (typeof item !== "object" || item === null) continue;
      const r = item as Record<string, unknown>;
      if (
        typeof r.id !== "string" ||
        typeof r.dimension !== "string" ||
        !isIntCoord(r.center) ||
        typeof r.bounds !== "object" ||
        r.bounds === null ||
        !isIntCoord((r.bounds as Record<string, unknown>).min) ||
        !isIntCoord((r.bounds as Record<string, unknown>).max) ||
        typeof r.rimY !== "number" ||
        !Number.isInteger(r.rimY) ||
        typeof r.floorY !== "number" ||
        !Number.isInteger(r.floorY) ||
        typeof r.recordedAt !== "number" ||
        typeof r.affectedBlockCount !== "number"
      ) {
        continue;
      }
      let destroyedCells: readonly ExplosionCraterCoord[] | undefined;
      if (Array.isArray(r.destroyedCells)) {
        const valid = dedupeCraterCells(
          r.destroyedCells.filter(isIntCoord),
          MAX_TRACKED_CRATER_CELLS
        );
        if (valid.length > 0) destroyedCells = valid;
      }
      parsed.push(
        Object.freeze({
          id: r.id,
          dimension: r.dimension,
          center: r.center,
          bounds: r.bounds as ExplosionCraterBounds,
          rimY: r.rimY,
          floorY: r.floorY,
          recordedAt: r.recordedAt,
          affectedBlockCount: r.affectedBlockCount,
          ...(destroyedCells === undefined ? {} : { destroyedCells }),
        })
      );
    }
    return parsed;
  } catch {
    return [];
  }
}

export function saveExplosionCraters(
  filePath: string,
  craters: readonly TrackedExplosionCrater[]
): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(craters, null, 2), "utf8");
    renameSync(tmpPath, filePath);
  } catch {
    // Crater persistence is best-effort and must never disrupt the live session.
  }
}
