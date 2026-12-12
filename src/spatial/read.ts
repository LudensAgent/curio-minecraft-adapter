/**
 * Bounded, immutable reads over the Minecraft voxel backend.
 *
 * The port never hands a live Section, typed array or SDK object to L5. A
 * resident Section is copied by `sectionAt`; the copy is consumed here and
 * only plain frozen facts leave the module. Unobserved, not-resident,
 * unreadable, budget-truncated and stale evidence stay distinct.
 */

import { createHash } from "node:crypto";

import {
  isAirState,
  type CellEvidence,
  type Observation,
  type Section,
  type SectionKey,
} from "@ludensagent/minecraft-3d-memory";
import type { WorkingSetManager } from "@ludensagent/minecraft-3d-memory/storage/sqlite";
import type {
  ResourceDiagnostics,
  ResourceIssue,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialCoverage,
  SpatialCoverageGap,
  SpatialElementFact,
  SpatialFactField,
  SpatialPartitionSnapshot,
  SpatialReadLimits,
  SpatialReadTarget,
  SpatialReadWindowResult,
  SpatialScope,
  SpatialWindowSnapshot,
} from "@ludensagent/cognitive-resources/spatial/contracts";
import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts/errors";

import type { VoxelMap } from "@ludensagent/minecraft-3d-memory";
import type { ResolvedSpatialConfig } from "./types.ts";

const SECTION_SIZE = 16;

export interface SpatialReadRuntime {
  readonly map: VoxelMap;
  readonly manager: WorkingSetManager | null;
  readonly prepareBatch?: (
    batch: readonly SectionKey[],
    signal?: AbortSignal
  ) => Promise<Awaited<ReturnType<WorkingSetManager["prepare"]>>>;
  readonly releasePins: (tokens: readonly string[]) => void;
  readonly maxPrepareBatchSections: number;
  readonly config: ResolvedSpatialConfig;
  readonly sourceEpoch: number;
  readonly sessionId: string;
  /** True when evidence persisted by a previous session reads as STALE. */
  readonly staleRestoredEvidence: boolean;
}

export interface SectionKeyWithKey {
  readonly key: SectionKey;
  readonly id: string;
}

interface Bounds3 {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export function partitionIdOf(key: SectionKey): string {
  return `section:${key.cx},${key.cz},${key.sy}`;
}

function sectionKeyFor(
  worldId: string,
  dim: string,
  cx: number,
  cz: number,
  sy: number
): SectionKey {
  return { worldId, dim, cx, cz, sy };
}

function clampInteger(value: number): number {
  return Math.floor(value);
}

function boundsFromTarget(
  target: Extract<SpatialReadTarget, { kind: "metric-window" }>
): Bounds3 {
  const bounds = target.bounds;
  if (bounds.kind !== "bounds-3d") {
    throw new DomainProviderError(
      "unsupported_operation",
      "the Minecraft voxel backend supports bounds-3d reads only"
    );
  }
  return {
    min: [
      clampInteger(bounds.min[0]),
      clampInteger(bounds.min[1]),
      clampInteger(bounds.min[2]),
    ],
    max: [
      clampInteger(bounds.max[0]),
      clampInteger(bounds.max[1]),
      clampInteger(bounds.max[2]),
    ],
  };
}

function expandBounds(bounds: Bounds3, halo: number): Bounds3 {
  if (halo === 0) return bounds;
  return {
    min: [bounds.min[0] - halo, bounds.min[1] - halo, bounds.min[2] - halo],
    max: [bounds.max[0] + halo, bounds.max[1] + halo, bounds.max[2] + halo],
  };
}

function cellCount(bounds: Bounds3): number {
  return (
    (bounds.max[0] - bounds.min[0] + 1) *
    (bounds.max[1] - bounds.min[1] + 1) *
    (bounds.max[2] - bounds.min[2] + 1)
  );
}

function boundsText(bounds: Bounds3): string {
  return `bounds-3d:${bounds.min.join(",")}:${bounds.max.join(",")}`;
}

function sectionsForBounds(
  worldId: string,
  dim: string,
  bounds: Bounds3
): SectionKeyWithKey[] {
  const minCx = Math.floor(bounds.min[0] / SECTION_SIZE);
  const maxCx = Math.floor(bounds.max[0] / SECTION_SIZE);
  const minCz = Math.floor(bounds.min[2] / SECTION_SIZE);
  const maxCz = Math.floor(bounds.max[2] / SECTION_SIZE);
  const minSy = Math.floor(bounds.min[1] / SECTION_SIZE);
  const maxSy = Math.floor(bounds.max[1] / SECTION_SIZE);
  const keys: SectionKeyWithKey[] = [];
  for (let cx = minCx; cx <= maxCx; cx += 1) {
    for (let cz = minCz; cz <= maxCz; cz += 1) {
      for (let sy = minSy; sy <= maxSy; sy += 1) {
        const key = sectionKeyFor(worldId, dim, cx, cz, sy);
        keys.push({ key, id: partitionIdOf(key) });
      }
    }
  }
  return keys;
}

function overlapVolume(key: SectionKey, bounds: Bounds3): number {
  const minX = Math.max(bounds.min[0], key.cx * SECTION_SIZE);
  const maxX = Math.min(bounds.max[0], key.cx * SECTION_SIZE + SECTION_SIZE - 1);
  const minY = Math.max(bounds.min[1], key.sy * SECTION_SIZE);
  const maxY = Math.min(bounds.max[1], key.sy * SECTION_SIZE + SECTION_SIZE - 1);
  const minZ = Math.max(bounds.min[2], key.cz * SECTION_SIZE);
  const maxZ = Math.min(bounds.max[2], key.cz * SECTION_SIZE + SECTION_SIZE - 1);
  if (minX > maxX || minY > maxY || minZ > maxZ) return 0;
  return (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
}

export interface ResidencyPreparation {
  readonly resident: ReadonlySet<string>;
  readonly loading: ReadonlySet<string>;
  readonly unreadable: ReadonlySet<string>;
  readonly absent: ReadonlySet<string>;
  readonly leaseTokens: readonly string[];
  /** Sections that were already resident before this preparation. */
  readonly alreadyResident: number;
  /** Sections actually evicted by the working-set prepare calls. */
  readonly evicted: number;
}

function residencyOf(
  map: VoxelMap,
  key: SectionKey
): "resident" | "not_resident" | "loading" | "load_failed" | "no_record" {
  return map.sectionResidency(key).residency;
}

export async function prepareSections(
  runtime: SpatialReadRuntime,
  keys: readonly SectionKeyWithKey[],
  signal: AbortSignal | undefined
): Promise<ResidencyPreparation> {
  signal?.throwIfAborted();
  const resident = new Set<string>();
  const loading = new Set<string>();
  const unreadable = new Set<string>();
  const absent = new Set<string>();
  const toLoad: SectionKey[] = [];
  let alreadyResident = 0;
  for (const entry of keys) {
    switch (residencyOf(runtime.map, entry.key)) {
      case "resident":
        resident.add(entry.id);
        alreadyResident += 1;
        break;
      case "loading":
        loading.add(entry.id);
        break;
      case "load_failed":
        unreadable.add(entry.id);
        break;
      case "no_record":
        // Never observed and never committed: the cell state is unknown, not
        // a failed read. It must not be confused with a missing resident page.
        absent.add(entry.id);
        break;
      case "not_resident":
        toLoad.push(entry.key);
        break;
    }
  }
  const leaseTokens: string[] = [];
  let evicted = 0;
  if (toLoad.length > 0 && runtime.manager !== null) {
    try {
      const batchSize = Math.max(1, runtime.maxPrepareBatchSections);
      const pending: SectionKey[][] = [];
      for (let index = 0; index < toLoad.length; index += batchSize) {
        pending.push(toLoad.slice(index, index + batchSize));
      }
      while (pending.length > 0) {
        const batch = pending.shift()!;
        const prepared =
          runtime.prepareBatch !== undefined
            ? await runtime.prepareBatch(batch, signal)
            : await runtime.manager.prepare(batch);
        // Record the lease before any abort check: a cancellation after a
        // successful prepare must still release the acquired pins.
        if (prepared.lease.token.length > 0) leaseTokens.push(prepared.lease.token);
        signal?.throwIfAborted();
        if (
          prepared.status === "failed" &&
          prepared.capacity?.kind === "byte_capacity" &&
          batch.length > 1
        ) {
          // A multi-section batch may exceed the resident byte ceiling while
          // smaller sub-batches still fit; split so valid sections load instead
          // of atomically dropping the entire batch.
          const mid = Math.floor(batch.length / 2);
          pending.unshift(batch.slice(0, mid), batch.slice(mid));
          continue;
        }
        for (const key of prepared.prepared) resident.add(partitionIdOf(key));
        for (const key of prepared.noRecord) absent.add(partitionIdOf(key));
        for (const key of prepared.notReady) loading.add(partitionIdOf(key));
        evicted += prepared.evicted.length;
        if (prepared.status === "failed") {
          for (const key of batch) unreadable.add(partitionIdOf(key));
        }
      }
    } catch (error) {
      releaseLeases(runtime, leaseTokens);
      throw error;
    }
  } else {
    for (const key of toLoad) {
      // Manual residency is always enabled here; this branch only guards a
      // composition that explicitly disabled the manager.
      unreadable.add(partitionIdOf(key));
    }
  }
  return { resident, loading, unreadable, absent, leaseTokens, alreadyResident, evicted };
}

export function releaseLeases(
  runtime: SpatialReadRuntime,
  tokens: readonly string[]
): void {
  if (tokens.length === 0) return;
  try {
    runtime.releasePins(tokens);
  } catch {
    // A release failure is a residency diagnostic, not a read failure. The
    // session close path remains the final owner of the pin.
  }
}

function evidenceIsFresh(
  evidence: CellEvidence,
  runtime: SpatialReadRuntime
): boolean {
  if (evidence.freshness === "STALE") return false;
  if (runtime.staleRestoredEvidence !== true) return true;
  return evidence.observation.sessionId === runtime.sessionId;
}

function sessionStateOf(
  section: Section,
  sessionId: string
): "current" | "restored" | "mixed" | "empty" {
  let current = false;
  let other = false;
  for (const evidence of section.evidence.values()) {
    if (evidence.observation.sessionId === sessionId) current = true;
    else other = true;
  }
  if (current && other) return "mixed";
  if (current) return "current";
  if (other) return "restored";
  return "empty";
}

export function sectionVersionOf(
  section: Section,
  sessionId: string
): string {
  return `r${section.revision}:${section.lastObservedAt ?? 0}:${sessionStateOf(section, sessionId)}`;
}

export function elementVersionOf(
  evidence: CellEvidence,
  runtime: SpatialReadRuntime
): string {
  return `r${evidence.revision}:${evidenceIsFresh(evidence, runtime) ? "fresh" : "stale"}`;
}

function positionOf(
  key: SectionKey,
  index: number
): { x: number; y: number; z: number } {
  const lx = index % SECTION_SIZE;
  const lz = Math.floor(index / SECTION_SIZE) % SECTION_SIZE;
  const ly = Math.floor(index / (SECTION_SIZE * SECTION_SIZE));
  return {
    x: key.cx * SECTION_SIZE + lx,
    y: key.sy * SECTION_SIZE + ly,
    z: key.cz * SECTION_SIZE + lz,
  };
}

function inBounds(
  x: number,
  y: number,
  z: number,
  bounds: Bounds3
): boolean {
  return (
    x >= bounds.min[0] &&
    x <= bounds.max[0] &&
    y >= bounds.min[1] &&
    y <= bounds.max[1] &&
    z >= bounds.min[2] &&
    z <= bounds.max[2]
  );
}

function elementOf(
  observation: Observation,
  evidence: CellEvidence,
  partitionId: string,
  state: SpatialElementFact["state"],
  runtime: SpatialReadRuntime,
  includeMaterial: boolean
): SpatialElementFact {
  // Strict zero-x-ray boundary: `local_rescan` observations come from the
  // bounded navigation collision cube and can sample behind solid walls. Keep
  // their occupancy available for pathfinding, but only expose `material` when
  // the block identity was genuinely observed via DDA vision or a direct agent
  // action (or when the cell is empty air).
  const materialVisible =
    includeMaterial &&
    (state === "empty" ||
      observation.source === "vision" ||
      observation.source === "agent_action");
  return {
    partitionId,
    coordinates: [observation.pos.x, observation.pos.y, observation.pos.z],
    state,
    ...(materialVisible ? { material: observation.state.name } : {}),
    version: elementVersionOf(evidence, runtime),
  };
}

interface SectionRead {
  readonly key: SectionKey;
  readonly id: string;
  readonly section: Section | null;
  readonly version: string;
  readonly elements: readonly SpatialElementFact[];
  readonly emptyCount: number;
  readonly occupiedCount: number;
  readonly staleCount: number;
  readonly partialStateCount: number;
  readonly unknownCount: number;
  readonly oldestObservedAt: number | null;
  readonly bytes: number;
  readonly truncated: boolean;
}

function readSection(
  runtime: SpatialReadRuntime,
  entry: SectionKeyWithKey,
  bounds: Bounds3,
  remainingElements: number,
  remainingBytes: number,
  includeMaterial: boolean
): SectionRead {
  const section = runtime.map.sectionAt(
    entry.key.dim,
    entry.key.cx * SECTION_SIZE,
    entry.key.sy * SECTION_SIZE,
    entry.key.cz * SECTION_SIZE
  );
  if (section === null) {
    return {
      key: entry.key,
      id: entry.id,
      section: null,
      version: "absent",
      elements: [],
      emptyCount: 0,
      occupiedCount: 0,
      staleCount: 0,
      partialStateCount: 0,
      unknownCount: 0,
      oldestObservedAt: null,
      bytes: 0,
      truncated: false,
    };
  }
  const version = sectionVersionOf(section, runtime.sessionId);
  const overlap = overlapVolume(entry.key, bounds);
  const elements: SpatialElementFact[] = [];
  let emptyCount = 0;
  let occupiedCount = 0;
  let staleCount = 0;
  let partialStateCount = 0;
  let oldestObservedAt: number | null = null;
  let bytes = 0;
  let observedInWindow = 0;
  for (const [index, evidence] of section.evidence) {
    const pos = positionOf(entry.key, index);
    if (!inBounds(pos.x, pos.y, pos.z, bounds)) continue;
    observedInWindow += 1;
    const observedAt = evidence.observation.observedAt;
    oldestObservedAt =
      oldestObservedAt === null ? observedAt : Math.min(oldestObservedAt, observedAt);
    const fresh = evidenceIsFresh(evidence, runtime);
    const air = isAirState(evidence.observation.state);
    if (!fresh) {
      staleCount += 1;
      elements.push(elementOf(evidence.observation, evidence, entry.id, "partial", runtime, includeMaterial && !air));
    } else if (air) {
      emptyCount += 1;
      elements.push(elementOf(evidence.observation, evidence, entry.id, "empty", runtime, includeMaterial));
    } else {
      occupiedCount += 1;
      if (!evidence.observation.stateComplete) partialStateCount += 1;
      elements.push(elementOf(evidence.observation, evidence, entry.id, "occupied", runtime, includeMaterial));
    }
    bytes += Buffer.byteLength(JSON.stringify(elements[elements.length - 1]), "utf8");
    if (
      elements.length > remainingElements ||
      bytes > remainingBytes
    ) {
      return {
        key: entry.key,
        id: entry.id,
        section,
        version,
        elements: [],
        emptyCount: 0,
        occupiedCount: 0,
        staleCount: 0,
        partialStateCount: 0,
        unknownCount: overlap,
        oldestObservedAt: null,
        bytes: 0,
        truncated: true,
      };
    }
  }
  return {
    key: entry.key,
    id: entry.id,
    section,
    version,
    elements,
    emptyCount,
    occupiedCount,
    staleCount,
    partialStateCount,
    unknownCount: overlap - observedInWindow,
    oldestObservedAt,
    bytes,
    truncated: false,
  };
}

function issue(
  providerId: string,
  code: string,
  message: string
): ResourceIssue {
  return { providerId, code, retryable: false, message };
}

function diagnosticsOf(
  providerId: string,
  complete: boolean,
  truncated: boolean,
  issues: readonly ResourceIssue[]
): ResourceDiagnostics {
  return Object.freeze({
    completeness: complete ? "complete" : "partial",
    failedProviderIds: Object.freeze([]) as readonly string[],
    notQueriedProviderIds: Object.freeze([]) as readonly string[],
    truncated,
    issues: Object.freeze(issues.slice(0, 64)),
  });
}

function revisionOf(
  scope: SpatialScope,
  descriptor: string,
  versions: readonly string[]
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        scope.worldId,
        scope.generation,
        scope.spaceId,
        scope.sourceEpoch,
        descriptor,
        [...versions].sort(),
      ])
    )
    .digest("hex")
    .slice(0, 40);
}

function partitionSnapshot(
  read: SectionRead,
  state: SpatialPartitionSnapshot["state"],
  detail?: string
): SpatialPartitionSnapshot {
  return Object.freeze({
    partitionId: read.id,
    version: read.version,
    state,
    elementCount: read.elements.length,
    ...(detail === undefined ? {} : { detail }),
  });
}

const METRIC_FIELDS: ReadonlySet<SpatialFactField> = new Set([
  "occupancy",
  "material",
]);
const TOPOLOGY_FIELDS: ReadonlySet<SpatialFactField> = new Set(["occupancy"]);

function assertFields(
  fields: readonly SpatialFactField[],
  supported: ReadonlySet<SpatialFactField>,
  operation: string
): void {
  const unsupported = fields.find((field) => !supported.has(field));
  if (unsupported !== undefined) {
    throw new DomainProviderError(
      "unsupported_operation",
      `${operation} does not provide spatial field ${unsupported}`
    );
  }
}

function orderSectionsForRead(
  runtime: SpatialReadRuntime,
  sections: readonly SectionKeyWithKey[],
  bounds: Bounds3,
  maxPartitions: number
): readonly SectionKeyWithKey[] {
  if (sections.length <= 1) return sections;
  const centerX = (bounds.min[0] + bounds.max[0]) / 2;
  const centerY = (bounds.min[1] + bounds.max[1]) / 2;
  const centerZ = (bounds.min[2] + bounds.max[2]) / 2;
  const prioritizeRecorded = sections.length > maxPartitions;
  const distanceSq = (key: SectionKey): number => {
    const dx = key.cx * SECTION_SIZE + SECTION_SIZE / 2 - 0.5 - centerX;
    const dy = key.sy * SECTION_SIZE + SECTION_SIZE / 2 - 0.5 - centerY;
    const dz = key.cz * SECTION_SIZE + SECTION_SIZE / 2 - 0.5 - centerZ;
    return dx * dx + dy * dy + dz * dz;
  };
  return [...sections]
    .map((entry) => ({
      entry,
      unrecorded:
        prioritizeRecorded && residencyOf(runtime.map, entry.key) === "no_record"
          ? 1
          : 0,
      distSq: distanceSq(entry.key),
    }))
    .sort((a, b) => {
      if (a.unrecorded !== b.unrecorded) return a.unrecorded - b.unrecorded;
      if (a.distSq !== b.distSq) return a.distSq - b.distSq;
      if (a.entry.key.cx !== b.entry.key.cx) return a.entry.key.cx - b.entry.key.cx;
      if (a.entry.key.cz !== b.entry.key.cz) return a.entry.key.cz - b.entry.key.cz;
      return a.entry.key.sy - b.entry.key.sy;
    })
    .map((item) => item.entry);
}

/**
 * One bounded metric region read. The result is always an immutable snapshot
 * bounded by the caller's element, partition, byte and wall-time limits.
 */
export async function readMetricWindow(
  runtime: SpatialReadRuntime,
  scope: SpatialScope,
  target: Extract<SpatialReadTarget, { kind: "metric-window" }>,
  fields: readonly SpatialFactField[],
  limits: SpatialReadLimits,
  signal: AbortSignal | undefined
): Promise<SpatialReadWindowResult> {
  assertFields(fields, METRIC_FIELDS, "spatial.read.voxel-window/v1");
  const startedAt = Date.now();
  const deadline = startedAt + limits.timeoutMs;
  const bounds = expandBounds(boundsFromTarget(target), target.halo ?? 0);
  assertBoundsSpan(bounds);
  const totalCells = cellCount(bounds);
  const allSections = orderSectionsForRead(
    runtime,
    sectionsForBounds(runtime.map.worldId, scope.spaceId, bounds),
    bounds,
    limits.maxPartitions
  );
  const scannedKeys = allSections.slice(0, limits.maxPartitions);
  const skippedSections = allSections.slice(limits.maxPartitions);

  const preparation = await prepareSections(runtime, scannedKeys, signal);
  const partitions: SpatialPartitionSnapshot[] = [];
  const elements: SpatialElementFact[] = [];
  const gaps: SpatialCoverageGap[] = [];
  let observedEmpty = 0;
  let observedOccupied = 0;
  let unknown = 0;
  let notResident = 0;
  let unreadable = 0;
  let unscanned = 0;
  let absentCells = 0;
  let stale = 0;
  let partialState = 0;
  let oldestObservedAt: number | null = null;
  let bytes = 0;
  let truncated = skippedSections.length > 0;
  const byteReserve = Math.max(1_024, Math.floor(limits.maxSnapshotBytes * 0.75));

  try {
    for (const entry of scannedKeys) {
      if (Date.now() > deadline) {
        throw new DomainProviderError(
          "timeout",
          "spatial read exceeded its deadline",
          { retryable: true }
        );
      }
      signal?.throwIfAborted();
      if (preparation.absent.has(entry.id)) {
        partitions.push(
          Object.freeze({
            partitionId: entry.id,
            version: "absent",
            state: "unscanned",
            elementCount: 0,
            detail: "no recorded observation",
          })
        );
        absentCells += overlapVolume(entry.key, bounds);
        continue;
      }
      if (preparation.loading.has(entry.id)) {
        partitions.push(
          Object.freeze({
            partitionId: entry.id,
            version: "unknown",
            state: "not-resident",
            elementCount: 0,
            detail: "section is loading",
          })
        );
        notResident += overlapVolume(entry.key, bounds);
        truncated = true;
        continue;
      }
      if (preparation.unreadable.has(entry.id)) {
        partitions.push(
          Object.freeze({
            partitionId: entry.id,
            version: "unknown",
            state: "unreadable",
            elementCount: 0,
            detail: "section could not be loaded",
          })
        );
        unreadable += overlapVolume(entry.key, bounds);
        truncated = true;
        continue;
      }
      const read = readSection(
        runtime,
        entry,
        bounds,
        limits.maxElements - elements.length,
        byteReserve - bytes,
        fields.includes("material")
      );
      if (read.section === null) {
        // Residency said resident but the section copy disappeared: that is a
        // backend inconsistency, not an unobserved range.
        partitions.push(
          Object.freeze({
            partitionId: entry.id,
            version: "unknown",
            state: "unreadable",
            elementCount: 0,
            detail: "resident section could not be copied",
          })
        );
        unreadable += overlapVolume(entry.key, bounds);
        truncated = true;
        continue;
      }
      const wouldOverflow =
        read.truncated ||
        elements.length + read.elements.length > limits.maxElements ||
        bytes + read.bytes > byteReserve;
      if (wouldOverflow) {
        partitions.push(partitionSnapshot(read, "unscanned", "budget not scanned"));
        unscanned += overlapVolume(entry.key, bounds);
        truncated = true;
        continue;
      }
      elements.push(...read.elements);
      bytes += read.bytes;
      observedEmpty += read.emptyCount;
      observedOccupied += read.occupiedCount;
      stale += read.staleCount;
      partialState += read.partialStateCount;
      unknown += read.unknownCount;
      if (read.oldestObservedAt !== null) {
        oldestObservedAt =
          oldestObservedAt === null
            ? read.oldestObservedAt
            : Math.min(oldestObservedAt, read.oldestObservedAt);
      }
      partitions.push(partitionSnapshot(read, "read"));
    }
  } finally {
    releaseLeases(runtime, preparation.leaseTokens);
  }

  if (skippedSections.length > 0) {
    let dropped = 0;
    for (const entry of skippedSections) dropped += overlapVolume(entry.key, bounds);
    unscanned += dropped;
  }
  if (absentCells > 0) {
    unknown += absentCells;
    gaps.push({
      reason: "unobserved",
      elementCount: absentCells,
      detail: "sections with no recorded observation",
    });
  }
  if (unscanned > 0) {
    gaps.push({
      reason: "budget-truncated",
      elementCount: unscanned,
      detail: "partitions or elements outside the read budget",
    });
  }
  if (notResident > 0) {
    gaps.push({
      reason: "not-resident",
      elementCount: notResident,
      detail: "committed sections could not be prepared",
    });
  }
  if (unreadable > 0) {
    gaps.push({
      reason: "read-failed",
      elementCount: unreadable,
      detail: "sections failed to load",
    });
  }
  if (unknown > 0) {
    gaps.push({
      reason: "unobserved",
      elementCount: unknown,
      detail: "cells without recorded evidence",
    });
  }
  if (stale > 0) {
    gaps.push({
      reason: "unobserved",
      elementCount: stale,
      detail: "stale evidence was not treated as current",
    });
  }
  const complete =
    !truncated &&
    unscanned === 0 &&
    notResident === 0 &&
    unreadable === 0 &&
    unknown === 0 &&
    stale === 0;

  const coverage: SpatialCoverage = Object.freeze({
    requestedExtent: boundsText(bounds),
    ...(truncated ? {} : { readExtent: boundsText(bounds) }),
    elementCount: totalCells,
    observedEmpty,
    observedOccupied,
    observedPresent: 0,
    unknown: unknown + stale,
    notResident,
    unreadable,
    unscanned,
    partitionsRead: partitions.filter((entry) => entry.state === "read").length,
    gaps: Object.freeze(gaps),
    complete,
  });

  const observedAt = oldestObservedAt;
  const snapshot: SpatialWindowSnapshot = Object.freeze({
    scope,
    revision: revisionOf(
      scope,
      boundsText(bounds),
      partitions.map((entry) => entry.version)
    ),
    sourceEpoch: scope.sourceEpoch,
    elements: Object.freeze(elements),
    partitions: Object.freeze(partitions),
    interfaces: Object.freeze([]),
    coverage,
    truncated,
    ...(observedAt === null ? {} : { observedAt }),
    recordedAt: Date.now(),
  });
  const issues: ResourceIssue[] = [];
  if (partialState > 0) {
    issues.push(
      issue(
        runtime.config.providerId,
        "minecraft.spatial.partial_state",
        `${partialState} occupied cells have no complete block-state properties`
      )
    );
  }
  const result: SpatialReadWindowResult = {
    snapshot,
    diagnostics: diagnosticsOf(
      runtime.config.providerId,
      complete,
      truncated,
      issues
    ),
  };
  return enforceResultBudget(result, limits, runtime.config.providerId);
}

function assertBoundsSpan(bounds: Bounds3): void {
  for (let axis = 0; axis < 3; axis += 1) {
    if (bounds.max[axis]! - bounds.min[axis]! > 1_040) {
      throw new DomainProviderError(
        "invalid_input",
        "metric reads are limited to 1024 cells per axis plus the halo"
      );
    }
  }
}

function parseSeed(seed: string): { x: number; y: number; z: number } | null {
  const parts = seed.split(",");
  if (parts.length !== 3) return null;
  const [x, y, z] = parts.map((part) => Number(part));
  if (
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    !Number.isSafeInteger(z)
  ) {
    return null;
  }
  return { x: x!, y: y!, z: z! };
}

function cellKey(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

const NEIGHBORS: readonly (readonly [number, number, number])[] = Object.freeze([
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
]);

/**
 * Bounded 6-neighbour expansion over already-observed cells.
 *
 * The result is a geometric neighbourhood, not a native topology graph: no
 * interface or transition link is fabricated. A neighbour with no recorded
 * evidence is reported unknown, never as open or blocked.
 */
export async function readTopologyNeighborhood(
  runtime: SpatialReadRuntime,
  scope: SpatialScope,
  target: Extract<SpatialReadTarget, { kind: "topology-neighborhood" }>,
  fields: readonly SpatialFactField[],
  limits: SpatialReadLimits,
  signal: AbortSignal | undefined
): Promise<SpatialReadWindowResult> {
  assertFields(fields, TOPOLOGY_FIELDS, "spatial.read.topology-neighborhood/v1");
  const startedAt = Date.now();
  const deadline = startedAt + limits.timeoutMs;
  const seeds = target.seeds.map((seed) => parseSeed(seed));
  const invalid = seeds.findIndex((seed) => seed === null);
  if (invalid !== -1) {
    throw new DomainProviderError(
      "invalid_input",
      `topology seed ${target.seeds[invalid]} is not an x,y,z cell`
    );
  }
  const seedPositions = seeds as { x: number; y: number; z: number }[];
  if (seedPositions.length === 0) {
    throw new DomainProviderError("invalid_input", "at least one topology seed is required");
  }
  if (target.seeds.length > 64 || target.maxHops > 64) {
    throw new DomainProviderError(
      "invalid_input",
      "topology reads are limited to 64 seeds and 64 hops"
    );
  }
  const maxHops = target.maxHops;
  const minX = Math.min(...seedPositions.map((seed) => seed.x)) - maxHops;
  const maxX = Math.max(...seedPositions.map((seed) => seed.x)) + maxHops;
  const minY = Math.min(...seedPositions.map((seed) => seed.y)) - maxHops;
  const maxY = Math.max(...seedPositions.map((seed) => seed.y)) + maxHops;
  const minZ = Math.min(...seedPositions.map((seed) => seed.z)) - maxHops;
  const maxZ = Math.max(...seedPositions.map((seed) => seed.z)) + maxHops;
  const searchBounds: Bounds3 = {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
  };
  const allSections = sectionsForBounds(runtime.map.worldId, scope.spaceId, searchBounds);
  const scannedKeys = allSections.slice(0, limits.maxPartitions);
  const skippedSections = allSections.slice(limits.maxPartitions);
  const preparation = await prepareSections(runtime, scannedKeys, signal);
  const partitions: SpatialPartitionSnapshot[] = [];
  const partitionVersions: string[] = [];
  const gaps: SpatialCoverageGap[] = [];
  const elements: SpatialElementFact[] = [];
  const unknownCells = new Map<string, { x: number; y: number; z: number }>();
  let observedEmpty = 0;
  let observedOccupied = 0;
  let partialState = 0;
  let oldestObservedAt: number | null = null;
  let truncated = skippedSections.length > 0;
  let unscanned = 0;

  for (const entry of scannedKeys) {
    if (preparation.absent.has(entry.id)) {
      partitions.push({
        partitionId: entry.id,
        version: "absent",
        state: "unscanned",
        elementCount: 0,
        detail: "no recorded observation",
      });
      continue;
    }
    if (preparation.loading.has(entry.id) || preparation.unreadable.has(entry.id)) {
      partitions.push({
        partitionId: entry.id,
        version: "unknown",
        state: preparation.loading.has(entry.id) ? "not-resident" : "unreadable",
        elementCount: 0,
      });
      truncated = true;
      continue;
    }
    const section = runtime.map.sectionAt(
      entry.key.dim,
      entry.key.cx * SECTION_SIZE,
      entry.key.sy * SECTION_SIZE,
      entry.key.cz * SECTION_SIZE
    );
    if (section === null) {
      partitions.push({
        partitionId: entry.id,
        version: "absent",
        state: "unscanned",
        elementCount: 0,
      });
      continue;
    }
    const version = sectionVersionOf(section, runtime.sessionId);
    partitionVersions.push(version);
    partitions.push({
      partitionId: entry.id,
      version,
      state: "read",
      elementCount: 0,
    });
  }

  const residentIds = new Set(
    partitions.filter((entry) => entry.state === "read").map((entry) => entry.partitionId)
  );

  interface QueueEntry {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly hops: number;
  }
  const queue: QueueEntry[] = [];
  const visited = new Set<string>();
  for (const seed of seedPositions) {
    const key = cellKey(seed.x, seed.y, seed.z);
    if (visited.has(key)) continue;
    visited.add(key);
    queue.push({ ...seed, hops: 0 });
  }

  try {
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      if (Date.now() > deadline) {
        throw new DomainProviderError(
          "timeout",
          "spatial topology read exceeded its deadline",
          { retryable: true }
        );
      }
      signal?.throwIfAborted();
      const current = queue[cursor]!;
      const cx = Math.floor(current.x / SECTION_SIZE);
      const cz = Math.floor(current.z / SECTION_SIZE);
      const sy = Math.floor(current.y / SECTION_SIZE);
      const id = partitionIdOf(sectionKeyFor(runtime.map.worldId, scope.spaceId, cx, cz, sy));
      if (!residentIds.has(id)) {
        unknownCells.set(cellKey(current.x, current.y, current.z), {
          x: current.x,
          y: current.y,
          z: current.z,
        });
        continue;
      }
      const view = runtime.map.cellAt(scope.spaceId, current.x, current.y, current.z);
      if (!view.observed) {
        unknownCells.set(cellKey(current.x, current.y, current.z), {
          x: current.x,
          y: current.y,
          z: current.z,
        });
        continue;
      }
      if (elements.length >= limits.maxElements) {
        truncated = true;
        unscanned += 1;
        continue;
      }
      const fresh = evidenceIsFresh(view.evidence, runtime);
      const air = isAirState(view.evidence.observation.state);
      const state: SpatialElementFact["state"] = !fresh
        ? "partial"
        : air
          ? "empty"
          : "occupied";
      if (state === "empty") observedEmpty += 1;
      else if (state === "occupied") {
        observedOccupied += 1;
        if (!view.evidence.observation.stateComplete) partialState += 1;
      }
      const observedAt = view.evidence.observation.observedAt;
      oldestObservedAt =
        oldestObservedAt === null ? observedAt : Math.min(oldestObservedAt, observedAt);
      elements.push(elementOf(view.evidence.observation, view.evidence, id, state, runtime, false));
      if (current.hops >= maxHops) continue;
      for (const [dx, dy, dz] of NEIGHBORS) {
        const next = {
          x: current.x + dx,
          y: current.y + dy,
          z: current.z + dz,
        };
        const nextKey = cellKey(next.x, next.y, next.z);
        if (visited.has(nextKey)) continue;
        visited.add(nextKey);
        queue.push({ ...next, hops: current.hops + 1 });
      }
    }
  } finally {
    releaseLeases(runtime, preparation.leaseTokens);
  }

  if (skippedSections.length > 0) {
    gaps.push({
      reason: "budget-truncated",
      elementCount: 0,
      detail: "partitions outside the topology read budget",
    });
  }
  if (unknownCells.size > 0) {
    gaps.push({
      reason: "unobserved",
      elementCount: unknownCells.size,
      detail: "neighbour cells without recorded evidence",
    });
  }
  if (unscanned > 0) {
    gaps.push({
      reason: "budget-truncated",
      elementCount: unscanned,
      detail: "reachable cells beyond the element budget",
    });
  }
  const complete = !truncated && unknownCells.size === 0;
  const coverage: SpatialCoverage = Object.freeze({
    requestedExtent: `topology:${seedPositions.length} seeds/${maxHops} hops`,
    elementCount: elements.length + unknownCells.size + unscanned,
    observedEmpty,
    observedOccupied,
    observedPresent: 0,
    unknown: unknownCells.size,
    notResident: 0,
    unreadable: 0,
    unscanned,
    partitionsRead: partitions.filter((entry) => entry.state === "read").length,
    gaps: Object.freeze(gaps),
    complete,
  });
  const snapshot: SpatialWindowSnapshot = Object.freeze({
    scope,
    revision: revisionOf(
      scope,
      coverage.requestedExtent,
      partitionVersions
    ),
    sourceEpoch: scope.sourceEpoch,
    elements: Object.freeze(elements),
    partitions: Object.freeze(partitions),
    interfaces: Object.freeze([]),
    coverage,
    truncated,
    ...(oldestObservedAt === null ? {} : { observedAt: oldestObservedAt }),
    recordedAt: Date.now(),
  });
  const issues: ResourceIssue[] = [];
  if (partialState > 0) {
    issues.push(
      issue(
        runtime.config.providerId,
        "minecraft.spatial.partial_state",
        `${partialState} occupied cells have no complete block-state properties`
      )
    );
  }
  const result: SpatialReadWindowResult = {
    snapshot,
    diagnostics: diagnosticsOf(
      runtime.config.providerId,
      complete,
      truncated,
      issues
    ),
  };
  return enforceResultBudget(result, limits, runtime.config.providerId);
}

function oversize(
  result: SpatialReadWindowResult,
  limits: SpatialReadLimits
): boolean {
  return (
    Buffer.byteLength(JSON.stringify(result.snapshot), "utf8") >
      limits.maxSnapshotBytes ||
    Buffer.byteLength(JSON.stringify(result), "utf8") > limits.maxResultBytes
  );
}

function enforceResultBudget(
  result: SpatialReadWindowResult,
  limits: SpatialReadLimits,
  providerId: string
): SpatialReadWindowResult {
  let current = result;
  while (oversize(current, limits)) {
    const elements = current.snapshot.elements;
    if (elements.length === 0) break;
    const nextLength = Math.floor(elements.length * 0.9);
    const kept = elements.slice(0, nextLength);
    const removed = elements.length - nextLength;
    let empty = 0;
    let occupied = 0;
    for (const element of kept) {
      if (element.state === "empty") empty += 1;
      else if (element.state === "occupied") occupied += 1;
    }
    current = {
      snapshot: Object.freeze({
        ...current.snapshot,
        elements: Object.freeze(kept),
        coverage: Object.freeze({
          ...current.snapshot.coverage,
          observedEmpty: empty,
          observedOccupied: occupied,
          unscanned: current.snapshot.coverage.unscanned + removed,
          gaps: Object.freeze([
            ...current.snapshot.coverage.gaps,
            {
              reason: "budget-truncated" as const,
              elementCount: removed,
              detail: "result byte budget",
            },
          ]),
          complete: false,
        }),
        truncated: true,
      }),
      diagnostics: diagnosticsOf(
        providerId,
        false,
        true,
        current.diagnostics.issues
      ),
    };
  }
  while (oversize(current, limits) && current.snapshot.partitions.length > 0) {
    const kept = current.snapshot.partitions.slice(
      0,
      Math.floor(current.snapshot.partitions.length * 0.9)
    );
    current = {
      snapshot: Object.freeze({
        ...current.snapshot,
        partitions: Object.freeze(kept),
        coverage: Object.freeze({
          ...current.snapshot.coverage,
          partitionsRead: kept.filter((entry) => entry.state === "read").length,
          gaps: Object.freeze([
            ...current.snapshot.coverage.gaps,
            {
              reason: "budget-truncated" as const,
              elementCount: 0,
              detail: "partition metadata byte budget",
            },
          ]),
          complete: false,
        }),
        truncated: true,
      }),
      diagnostics: diagnosticsOf(
        providerId,
        false,
        true,
        current.diagnostics.issues
      ),
    };
  }
  if (oversize(current, limits)) {
    throw new DomainProviderError(
      "invalid_input",
      "result byte budget is too small for an empty spatial snapshot"
    );
  }
  return current;
}
