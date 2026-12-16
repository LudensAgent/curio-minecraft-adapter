/**
 * Read-only 2D chunk-level coverage and blank-region analysis over persisted
 * voxel observations.
 *
 * Pure fact projection: never reads live blocks, never scans unseen chunks,
 * and never prescribes exploration routes or targets.
 */

import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import { compassLabelFromBearing } from "../perception/sound.ts";
import type { MinecraftFootprintFact } from "./footprints.ts";

const CHUNK_SIZE = 16;
const MAX_GRID_CELLS = 16;
const MAX_SUMMARY_BOX_CHUNKS = 16_384;
const MAX_SUMMARY_GAPS = 4;
const MIN_WRAPPING_GAP_SPLIT_CHUNKS = 64;
const MIN_WRAPPING_GAP_SPLIT_SPAN = 4;

export const MAX_COVERAGE_SPAN_BLOCKS = 1024;
export const DEFAULT_COVERAGE_RADIUS_BLOCKS = 256;
export const DEFAULT_COVERAGE_CELL_SIZE = 64;
export const COVERAGE_GRID_LEGEND =
  "@=you .=0% :=1-39% o=40-79% #=80-100% N=up E=right";

export interface MinecraftSpatialCoverageBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface MinecraftSpatialCoverageGap {
  readonly bounds: MinecraftSpatialCoverageBounds;
  /** Center of an unobserved chunk nearest the gap's centroid (guaranteed inside the blank). */
  readonly center: { readonly x: number; readonly z: number };
  readonly chunks: number;
  readonly areaBlocks: number;
  readonly distance?: number;
  readonly bearing?: string;
  readonly nearestVisited?: {
    readonly position: MinecraftBlockPosition;
    /** Horizontal distance from this visited point to the nearest gap boundary chunk center. */
    readonly distance: number;
    /** Horizontal distance from referencePosition (player) to this visited point when in the same dimension. */
    readonly distanceFromReference?: number;
  };
}

export interface MinecraftSpatialCoverageQuadrant {
  readonly label: "NW" | "NE" | "SW" | "SE";
  readonly observedChunks: number;
  readonly totalChunks: number;
  readonly coveragePct: number;
}

export interface MinecraftSpatialCoverageResult {
  readonly bounds: MinecraftSpatialCoverageBounds;
  readonly observedChunks: number;
  readonly totalChunks: number;
  readonly coveragePct: number;
  readonly gridCellBlocks: number;
  readonly gridRows: readonly string[];
  readonly legend: string;
  readonly largestGaps: readonly MinecraftSpatialCoverageGap[];
  readonly truncated: boolean;
  readonly quadrantSplit?: { readonly x: number; readonly z: number };
  readonly quadrants?: readonly MinecraftSpatialCoverageQuadrant[];
}

export interface QueryObservedCoverageOptions {
  readonly dimension: string;
  readonly bounds: MinecraftSpatialCoverageBounds;
  readonly hasObservedChunk: (cx: number, cz: number) => boolean;
  readonly footprints?: readonly MinecraftFootprintFact[];
  readonly referencePosition?: MinecraftBlockPosition | null;
  readonly cellSize?: number;
  readonly limit?: number;
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function assertBounds(bounds: MinecraftSpatialCoverageBounds): void {
  const { minX, maxX, minZ, maxZ } = bounds;
  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(minZ) ||
    !Number.isFinite(maxZ)
  ) {
    throw new TypeError("bounds coordinates must be finite numbers");
  }
  if (minX > maxX || minZ > maxZ) {
    throw new TypeError("bounds must satisfy minX <= maxX and minZ <= maxZ");
  }
  if (
    maxX - minX > MAX_COVERAGE_SPAN_BLOCKS ||
    maxZ - minZ > MAX_COVERAGE_SPAN_BLOCKS
  ) {
    throw new TypeError(
      `bounds span must not exceed ${MAX_COVERAGE_SPAN_BLOCKS} blocks per axis`
    );
  }
}

interface RawGapComponent {
  readonly chunks: number;
  readonly minCx: number;
  readonly maxCx: number;
  readonly minCz: number;
  readonly maxCz: number;
  readonly center: { readonly x: number; readonly z: number };
  readonly boundaryChunks: ReadonlyArray<readonly [number, number]>;
  readonly distance?: number;
  readonly bearing?: string;
}

/**
 * Deduplicates visited footprints to one representative (most recent) point per
 * 16x16 chunk so nearest-visited lookup stays bounded and fast.
 */
function bucketVisitedFootprints(
  footprints: readonly MinecraftFootprintFact[] | undefined,
  dimension: string
): readonly MinecraftBlockPosition[] {
  if (footprints === undefined || footprints.length === 0) return [];
  const byChunk = new Map<string, MinecraftFootprintFact>();
  for (const entry of footprints) {
    if (entry.dimension !== dimension) continue;
    const key = `${Math.floor(entry.position.x / CHUNK_SIZE)},${Math.floor(entry.position.z / CHUNK_SIZE)}`;
    const prev = byChunk.get(key);
    if (prev === undefined || entry.visitedAt > prev.visitedAt) {
      byChunk.set(key, entry);
    }
  }
  return [...byChunk.values()].map((entry) => entry.position);
}

function findNearestVisitedToGap(
  visitedPoints: readonly MinecraftBlockPosition[],
  boundaryChunks: ReadonlyArray<readonly [number, number]>,
  referencePosition: MinecraftBlockPosition | null
): {
  readonly position: MinecraftBlockPosition;
  readonly distance: number;
  readonly distanceFromReference?: number;
} | undefined {
  if (visitedPoints.length === 0 || boundaryChunks.length === 0) return undefined;
  let bestPos: MinecraftBlockPosition | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (const pos of visitedPoints) {
    for (const [cx, cz] of boundaryChunks) {
      const dx = pos.x - (cx * CHUNK_SIZE + 8);
      const dz = pos.z - (cz * CHUNK_SIZE + 8);
      const distSq = dx * dx + dz * dz;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        bestPos = pos;
      }
    }
  }
  if (bestPos === null) return undefined;
  const distanceFromReference =
    referencePosition === null
      ? undefined
      : roundOneDecimal(Math.hypot(bestPos.x - referencePosition.x, bestPos.z - referencePosition.z));
  return Object.freeze({
    position: Object.freeze({ x: bestPos.x, y: bestPos.y, z: bestPos.z }),
    distance: roundOneDecimal(Math.sqrt(bestDistSq)),
    ...(distanceFromReference === undefined ? {} : { distanceFromReference }),
  });
}

export function queryObservedCoverage(
  options: QueryObservedCoverageOptions
): MinecraftSpatialCoverageResult {
  assertBounds(options.bounds);
  const rawCellSize = options.cellSize ?? DEFAULT_COVERAGE_CELL_SIZE;
  if (!Number.isFinite(rawCellSize) || rawCellSize < 16 || rawCellSize > 256) {
    throw new TypeError("cellSize must be between 16 and 256");
  }
  const limit = options.limit ?? 5;
  if (!Number.isInteger(limit) || limit < 1 || limit > 16) {
    throw new TypeError("limit must be an integer between 1 and 16");
  }

  const minCx = Math.floor(options.bounds.minX / CHUNK_SIZE);
  const maxCx = Math.floor(options.bounds.maxX / CHUNK_SIZE);
  const minCz = Math.floor(options.bounds.minZ / CHUNK_SIZE);
  const maxCz = Math.floor(options.bounds.maxZ / CHUNK_SIZE);
  const width = maxCx - minCx + 1;
  const depth = maxCz - minCz + 1;
  const totalChunks = width * depth;

  const alignedBounds: MinecraftSpatialCoverageBounds = Object.freeze({
    minX: minCx * CHUNK_SIZE,
    maxX: maxCx * CHUNK_SIZE + CHUNK_SIZE - 1,
    minZ: minCz * CHUNK_SIZE,
    maxZ: maxCz * CHUNK_SIZE + CHUNK_SIZE - 1,
  });

  const observed = new Uint8Array(totalChunks);
  let observedChunks = 0;
  for (let lz = 0; lz < depth; lz += 1) {
    const cz = minCz + lz;
    const rowOffset = lz * width;
    for (let lx = 0; lx < width; lx += 1) {
      if (options.hasObservedChunk(minCx + lx, cz)) {
        observed[rowOffset + lx] = 1;
        observedChunks += 1;
      }
    }
  }

  const ref = options.referencePosition ?? null;
  const buildGapComponent = (
    memberIndices: readonly number[],
    observedAdjacentBoundary: readonly (readonly [number, number])[],
    allBoundary: readonly (readonly [number, number])[]
  ): RawGapComponent => {
    let minCompCx = Number.POSITIVE_INFINITY;
    let maxCompCx = Number.NEGATIVE_INFINITY;
    let minCompCz = Number.POSITIVE_INFINITY;
    let maxCompCz = Number.NEGATIVE_INFINITY;
    let sumCx = 0;
    let sumCz = 0;
    for (const idx of memberIndices) {
      const cx = minCx + (idx % width);
      const cz = minCz + Math.floor(idx / width);
      if (cx < minCompCx) minCompCx = cx;
      if (cx > maxCompCx) maxCompCx = cx;
      if (cz < minCompCz) minCompCz = cz;
      if (cz > maxCompCz) maxCompCz = cz;
      sumCx += cx;
      sumCz += cz;
    }
    const count = memberIndices.length;
    const centroidCx = sumCx / count;
    const centroidCz = sumCz / count;
    let bestCx = minCompCx;
    let bestCz = minCompCz;
    let bestCentroidDistSq = Number.POSITIVE_INFINITY;
    for (const idx of memberIndices) {
      const cx = minCx + (idx % width);
      const cz = minCz + Math.floor(idx / width);
      const d2 = (cx - centroidCx) ** 2 + (cz - centroidCz) ** 2;
      if (d2 < bestCentroidDistSq) {
        bestCentroidDistSq = d2;
        bestCx = cx;
        bestCz = cz;
      }
    }
    const center = Object.freeze({
      x: bestCx * CHUNK_SIZE + 8,
      z: bestCz * CHUNK_SIZE + 8,
    });
    let distance: number | undefined;
    let bearing: string | undefined;
    if (ref !== null) {
      const dx = center.x - ref.x;
      const dz = center.z - ref.z;
      distance = roundOneDecimal(Math.hypot(dx, dz));
      bearing =
        dx === 0 && dz === 0
          ? "here"
          : (compassLabelFromBearing(Math.atan2(-dx, -dz)) ?? "here");
    }
    return {
      chunks: count,
      minCx: minCompCx,
      maxCx: maxCompCx,
      minCz: minCompCz,
      maxCz: maxCompCz,
      center,
      boundaryChunks:
        observedAdjacentBoundary.length > 0
          ? observedAdjacentBoundary
          : allBoundary,
      ...(distance === undefined ? {} : { distance }),
      ...(bearing === undefined ? {} : { bearing }),
    };
  };

  const visitedMask = new Uint8Array(totalChunks);
  const queue = new Int32Array(totalChunks);
  const components: RawGapComponent[] = [];

  for (let start = 0; start < totalChunks; start += 1) {
    if (observed[start] === 1 || visitedMask[start] === 1) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visitedMask[start] = 1;

    let minCompLx = width;
    let maxCompLx = -1;
    let minCompLz = depth;
    let maxCompLz = -1;
    const observedAdjacentBoundary: Array<readonly [number, number]> = [];
    const allBoundary: Array<readonly [number, number]> = [];

    while (head < tail) {
      const idx = queue[head++]!;
      const lx = idx % width;
      const lz = Math.floor(idx / width);
      const cx = minCx + lx;
      const cz = minCz + lz;
      if (lx < minCompLx) minCompLx = lx;
      if (lx > maxCompLx) maxCompLx = lx;
      if (lz < minCompLz) minCompLz = lz;
      if (lz > maxCompLz) maxCompLz = lz;

      let touchesObserved = false;
      let touchesEdge = false;
      const neighbors: ReadonlyArray<readonly [number, number]> = [
        [lx - 1, lz],
        [lx + 1, lz],
        [lx, lz - 1],
        [lx, lz + 1],
      ];
      for (const [nx, nz] of neighbors) {
        if (nx < 0 || nx >= width || nz < 0 || nz >= depth) {
          touchesEdge = true;
          continue;
        }
        const nIdx = nz * width + nx;
        if (observed[nIdx] === 1) {
          touchesObserved = true;
        } else if (visitedMask[nIdx] === 0) {
          visitedMask[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      }
      if (touchesObserved) {
        observedAdjacentBoundary.push([cx, cz]);
      }
      if (touchesObserved || touchesEdge) {
        allBoundary.push([cx, cz]);
      }
    }

    const count = tail;
    const spanX = maxCompLx - minCompLx + 1;
    const spanZ = maxCompLz - minCompLz + 1;
    // A large blank component whose bounding box encloses observed chunks
    // wraps around explored terrain like a ring; splitting it into quadrant
    // sub-regions keeps each gap's center, bearing, and nearest-visited point
    // anchored in its actual blank sector rather than an average across sides.
    let bboxObserved = 0;
    if (
      count >= MIN_WRAPPING_GAP_SPLIT_CHUNKS &&
      spanX >= MIN_WRAPPING_GAP_SPLIT_SPAN &&
      spanZ >= MIN_WRAPPING_GAP_SPLIT_SPAN
    ) {
      for (let lz = minCompLz; lz <= maxCompLz; lz += 1) {
        const rowOffset = lz * width;
        for (let lx = minCompLx; lx <= maxCompLx; lx += 1) {
          if (observed[rowOffset + lx] === 1) bboxObserved += 1;
        }
      }
    }

    if (bboxObserved > 0) {
      const splitLx = minCompLx + Math.floor(spanX / 2);
      const splitLz = minCompLz + Math.floor(spanZ / 2);
      const quadMembers: [number[], number[], number[], number[]] = [[], [], [], []];
      const quadObsBoundary: [
        Array<readonly [number, number]>,
        Array<readonly [number, number]>,
        Array<readonly [number, number]>,
        Array<readonly [number, number]>,
      ] = [[], [], [], []];
      const quadAllBoundary: [
        Array<readonly [number, number]>,
        Array<readonly [number, number]>,
        Array<readonly [number, number]>,
        Array<readonly [number, number]>,
      ] = [[], [], [], []];
      for (let i = 0; i < count; i += 1) {
        const idx = queue[i]!;
        const lx = idx % width;
        const lz = Math.floor(idx / width);
        const cx = minCx + lx;
        const cz = minCz + lz;
        const q = (lz >= splitLz ? 2 : 0) + (lx >= splitLx ? 1 : 0);
        quadMembers[q]!.push(idx);
        let touchesObserved = false;
        let touchesSubEdge =
          lx === minCompLx ||
          lx === maxCompLx ||
          lx === splitLx - 1 ||
          lx === splitLx ||
          lz === minCompLz ||
          lz === maxCompLz ||
          lz === splitLz - 1 ||
          lz === splitLz;
        const neighbors: ReadonlyArray<readonly [number, number]> = [
          [lx - 1, lz],
          [lx + 1, lz],
          [lx, lz - 1],
          [lx, lz + 1],
        ];
        for (const [nx, nz] of neighbors) {
          if (nx >= 0 && nx < width && nz >= 0 && nz < depth && observed[nz * width + nx] === 1) {
            touchesObserved = true;
            break;
          }
        }
        if (touchesObserved) quadObsBoundary[q]!.push([cx, cz]);
        if (touchesObserved || touchesSubEdge) quadAllBoundary[q]!.push([cx, cz]);
      }
      for (let q = 0; q < 4; q += 1) {
        if (quadMembers[q]!.length === 0) continue;
        components.push(
          buildGapComponent(quadMembers[q]!, quadObsBoundary[q]!, quadAllBoundary[q]!)
        );
      }
    } else {
      const members = Array.from(queue.subarray(0, count));
      components.push(buildGapComponent(members, observedAdjacentBoundary, allBoundary));
    }
  }

  components.sort((a, b) => {
    if (b.chunks !== a.chunks) return b.chunks - a.chunks;
    const da = a.distance ?? Number.POSITIVE_INFINITY;
    const db = b.distance ?? Number.POSITIVE_INFINITY;
    if (da !== db) return da - db;
    return a.minCx - b.minCx || a.minCz - b.minCz;
  });

  const visitedPoints = bucketVisitedFootprints(
    options.footprints,
    options.dimension
  );
  const largestGaps: MinecraftSpatialCoverageGap[] = components
    .slice(0, limit)
    .map((comp) => {
      const nearestVisited = findNearestVisitedToGap(
        visitedPoints,
        comp.boundaryChunks,
        ref
      );
      return Object.freeze({
        bounds: Object.freeze({
          minX: comp.minCx * CHUNK_SIZE,
          maxX: comp.maxCx * CHUNK_SIZE + CHUNK_SIZE - 1,
          minZ: comp.minCz * CHUNK_SIZE,
          maxZ: comp.maxCz * CHUNK_SIZE + CHUNK_SIZE - 1,
        }),
        center: comp.center,
        chunks: comp.chunks,
        areaBlocks: comp.chunks * CHUNK_SIZE * CHUNK_SIZE,
        ...(comp.distance === undefined ? {} : { distance: comp.distance }),
        ...(comp.bearing === undefined ? {} : { bearing: comp.bearing }),
        ...(nearestVisited === undefined ? {} : { nearestVisited }),
      });
    });

  const requestedCellChunks = Math.max(1, Math.round(rawCellSize / CHUNK_SIZE));
  const cellChunks = Math.max(
    requestedCellChunks,
    Math.ceil(Math.max(width, depth) / MAX_GRID_CELLS)
  );
  const gridCellBlocks = cellChunks * CHUNK_SIZE;
  const gridCols = Math.ceil(width / cellChunks);
  const gridRowCount = Math.ceil(depth / cellChunks);

  const refCellCol =
    ref !== null &&
    ref.x >= alignedBounds.minX &&
    ref.x <= alignedBounds.maxX &&
    ref.z >= alignedBounds.minZ &&
    ref.z <= alignedBounds.maxZ
      ? Math.floor((Math.floor(ref.x / CHUNK_SIZE) - minCx) / cellChunks)
      : -1;
  const refCellRow =
    refCellCol >= 0 && ref !== null
      ? Math.floor((Math.floor(ref.z / CHUNK_SIZE) - minCz) / cellChunks)
      : -1;

  const rowLabels: string[] = [];
  let maxLabelWidth = 0;
  for (let gr = 0; gr < gridRowCount; gr += 1) {
    const label = String((minCz + gr * cellChunks) * CHUNK_SIZE);
    rowLabels.push(label);
    if (label.length > maxLabelWidth) maxLabelWidth = label.length;
  }

  const gridRows: string[] = [];
  for (let gr = 0; gr < gridRowCount; gr += 1) {
    const lzStart = gr * cellChunks;
    const lzEnd = Math.min(depth, lzStart + cellChunks);
    let chars = "";
    for (let gc = 0; gc < gridCols; gc += 1) {
      if (gr === refCellRow && gc === refCellCol) {
        chars += "@";
        continue;
      }
      const lxStart = gc * cellChunks;
      const lxEnd = Math.min(width, lxStart + cellChunks);
      let cellObs = 0;
      let cellTot = 0;
      for (let lz = lzStart; lz < lzEnd; lz += 1) {
        const rowOffset = lz * width;
        for (let lx = lxStart; lx < lxEnd; lx += 1) {
          cellTot += 1;
          cellObs += observed[rowOffset + lx]!;
        }
      }
      if (cellObs === 0) {
        chars += ".";
      } else {
        const ratio = cellObs / cellTot;
        chars += ratio < 0.4 ? ":" : ratio < 0.8 ? "o" : "#";
      }
    }
    gridRows.push(`Z=${rowLabels[gr]!.padStart(maxLabelWidth)}: ${chars}`);
  }

  let quadrantSplit: { readonly x: number; readonly z: number } | undefined;
  let quadrants: readonly MinecraftSpatialCoverageQuadrant[] | undefined;
  if (width >= 2 && depth >= 2) {
    const midLx = Math.floor(width / 2);
    const midLz = Math.floor(depth / 2);
    quadrantSplit = Object.freeze({
      x: (minCx + midLx) * CHUNK_SIZE,
      z: (minCz + midLz) * CHUNK_SIZE,
    });
    const labels: readonly ("NW" | "NE" | "SW" | "SE")[] = ["NW", "NE", "SW", "SE"];
    const obsCounts = [0, 0, 0, 0];
    const totCounts = [0, 0, 0, 0];
    for (let lz = 0; lz < depth; lz += 1) {
      const rowOffset = lz * width;
      const zBit = lz >= midLz ? 2 : 0;
      for (let lx = 0; lx < width; lx += 1) {
        const q = zBit + (lx >= midLx ? 1 : 0);
        totCounts[q]! += 1;
        obsCounts[q]! += observed[rowOffset + lx]!;
      }
    }
    quadrants = Object.freeze(
      labels.map((label, q) =>
        Object.freeze({
          label,
          observedChunks: obsCounts[q]!,
          totalChunks: totCounts[q]!,
          coveragePct: roundOneDecimal((obsCounts[q]! / totCounts[q]!) * 100),
        })
      )
    );
  }

  const coveragePct = roundOneDecimal((observedChunks / totalChunks) * 100);
  return Object.freeze({
    bounds: alignedBounds,
    observedChunks,
    totalChunks,
    coveragePct,
    gridCellBlocks,
    gridRows: Object.freeze(gridRows),
    legend: COVERAGE_GRID_LEGEND,
    largestGaps: Object.freeze(largestGaps),
    truncated: components.length > limit,
    ...(quadrantSplit === undefined ? {} : { quadrantSplit }),
    ...(quadrants === undefined ? {} : { quadrants }),
  });
}

export function formatObservedCoverageSummary(
  coverage: MinecraftSpatialCoverageResult,
  dimension: string,
  options?: { readonly currentDimension?: string }
): string {
  const {
    bounds,
    observedChunks,
    totalChunks,
    coveragePct,
    gridCellBlocks,
    gridRows,
    legend,
    largestGaps,
    quadrantSplit,
    quadrants,
  } = coverage;
  const crossDimNote =
    options?.currentDimension !== undefined && options.currentDimension !== dimension
      ? `, current=${options.currentDimension}`
      : "";
  const header =
    `spatial.query (coverage ${dimension}${crossDimNote}, x=${bounds.minX}..${bounds.maxX} z=${bounds.minZ}..${bounds.maxZ}): ` +
    `observed ${observedChunks}/${totalChunks} chunks (${coveragePct}%)`;
  const quadrantSection =
    quadrants !== undefined && quadrantSplit !== undefined
      ? `; box quadrants (box-center X=${quadrantSplit.x}, Z=${quadrantSplit.z}): ` +
        quadrants.map((q) => `${q.label} ${q.coveragePct}%`).join(", ")
      : "";
  const mapSection =
    `\n2D map (cell=${gridCellBlocks}m, X=${bounds.minX}..${bounds.maxX}, ${legend}):\n` +
    gridRows.join("\n");
  const shownGaps = largestGaps.slice(0, MAX_SUMMARY_GAPS);
  const hiddenGaps = largestGaps.length - shownGaps.length;
  const gapSection =
    largestGaps.length === 0
      ? "\nno unobserved chunks in bounds"
      : "\nlargest unobserved gaps: " +
        shownGaps
          .map((gap, index) => {
            const rel =
              gap.distance !== undefined && gap.bearing !== undefined
                ? `${gap.distance}m ${gap.bearing}`
                : "";
            const visited =
              gap.nearestVisited !== undefined
                ? gap.nearestVisited.distanceFromReference !== undefined
                  ? `nearest visited @(${gap.nearestVisited.position.x},${gap.nearestVisited.position.y},${gap.nearestVisited.position.z}) (${gap.nearestVisited.distanceFromReference}m from you, ${gap.nearestVisited.distance}m from gap edge)`
                  : `nearest visited @(${gap.nearestVisited.position.x},${gap.nearestVisited.position.y},${gap.nearestVisited.position.z}) (${gap.nearestVisited.distance}m from gap edge)`
                : "";
            const extra = [rel, visited].filter((part) => part.length > 0).join(", ");
            return `#${index + 1} center=(${gap.center.x},${gap.center.z}) [x=${gap.bounds.minX}..${gap.bounds.maxX}, z=${gap.bounds.minZ}..${gap.bounds.maxZ}] ${gap.chunks} chunks${extra.length > 0 ? ` (${extra})` : ""}`;
          })
          .join("; ") +
        (hiddenGaps > 0 ? `; +${hiddenGaps} more in coverage.largestGaps` : "");
  return `${header}${quadrantSection}${mapSection}${gapSection}`;
}

export interface ObservedBoxCoverageSummary {
  readonly observedChunks: number;
  readonly totalChunks: number;
  /** Prompt-cache-stable 5% bucket (exact 0 only when none, exact 100 only when full). */
  readonly bucketedPct: number;
}

/**
 * Lightweight chunk-coverage fraction inside an axis-aligned bounding box for
 * the periodic `minecraft:spatial_memory` summary. Returns null when the box
 * exceeds the summary budget or spans fewer than 4 chunks.
 */
export function summarizeObservedBoxCoverage(
  bounds: MinecraftSpatialCoverageBounds,
  hasObservedChunk: (cx: number, cz: number) => boolean
): ObservedBoxCoverageSummary | null {
  const minCx = Math.floor(bounds.minX / CHUNK_SIZE);
  const maxCx = Math.floor(bounds.maxX / CHUNK_SIZE);
  const minCz = Math.floor(bounds.minZ / CHUNK_SIZE);
  const maxCz = Math.floor(bounds.maxZ / CHUNK_SIZE);
  const width = maxCx - minCx + 1;
  const depth = maxCz - minCz + 1;
  const totalChunks = width * depth;
  if (totalChunks < 4 || totalChunks > MAX_SUMMARY_BOX_CHUNKS) return null;

  let observedChunks = 0;
  for (let cz = minCz; cz <= maxCz; cz += 1) {
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      if (hasObservedChunk(cx, cz)) observedChunks += 1;
    }
  }
  const bucketedPct =
    observedChunks === 0
      ? 0
      : observedChunks === totalChunks
        ? 100
        : Math.max(
            5,
            Math.min(95, Math.round((observedChunks / totalChunks) * 20) * 5)
          );
  return Object.freeze({ observedChunks, totalChunks, bucketedPct });
}
