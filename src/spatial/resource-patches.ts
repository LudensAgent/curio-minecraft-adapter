import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";

import type { FactGoneEvidence, FactStore, ResourceAnchorFact, Vec3Like } from "@ludensagent/minecraft-3d-memory";

import { formatRelativeBlockOffset, isResourceAnchorBlock, resourceMergeRadius, type ResourceMergeRadius } from "./semantics.ts";

const BUCKET_SIZE = 16;
const MAX_OFFSET = 16;
const OFFSET_AXIS_RADIX = 33;
const MAX_PACKED_OFFSET = OFFSET_AXIS_RADIX ** 3 - 1;
const RESOURCE_REFRESH_INTERVAL_MS = 15_000;

// At most 10,924 Base64 characters, leaving room for the other hostData fields.
export const MAX_PATCH_MEMBERS = 4096;

export function packPatchOffsets(pivot: Vec3Like, members: Iterable<Vec3Like>): string {
  const codes: number[] = [];
  for (const { x, y, z } of members) {
    const dx = x - pivot.x;
    const dy = y - pivot.y;
    const dz = z - pivot.z;
    if ([dx, dy, dz].every((offset) => Number.isInteger(offset) && Math.abs(offset) <= MAX_OFFSET)) {
      codes.push(((dx + MAX_OFFSET) * OFFSET_AXIS_RADIX + dy + MAX_OFFSET) * OFFSET_AXIS_RADIX + dz + MAX_OFFSET);
    }
  }
  codes.sort((a, b) => a - b);
  const bytes = Buffer.alloc(codes.length * 2);
  codes.forEach((code, index) => bytes.writeUInt16LE(code, index * 2));
  return bytes.toString("base64");
}

export function unpackPatchOffsets(pivot: Vec3Like, offsetsB64: unknown): Vec3Like[] | null {
  if (typeof offsetsB64 !== "string" || offsetsB64.length === 0) return null;
  const bytes = Buffer.from(offsetsB64, "base64");
  if (bytes.length === 0 || bytes.length % 2 !== 0 || bytes.toString("base64") !== offsetsB64) return null;
  const members: Vec3Like[] = [];
  for (let i = 0; i < bytes.length; i += 2) {
    const code = bytes.readUInt16LE(i);
    if (code > MAX_PACKED_OFFSET) return null;
    members.push({
      x: pivot.x + Math.floor(code / OFFSET_AXIS_RADIX ** 2) - MAX_OFFSET,
      y: pivot.y + Math.floor(code / OFFSET_AXIS_RADIX) % OFFSET_AXIS_RADIX - MAX_OFFSET,
      z: pivot.z + code % OFFSET_AXIS_RADIX - MAX_OFFSET,
    });
  }
  return members;
}

export interface ResourceCellSyncInput {
  readonly dim: string;
  readonly pos: Vec3Like;
  readonly rawName: string;
  readonly isResource: boolean;
  readonly mayIndexAnchor: boolean;
  readonly observedAt: number;
  readonly source: FactGoneEvidence["source"];
}

interface PatchEntry {
  readonly backingId: string;
  readonly dim: string;
  readonly label: string;
  readonly pivot: Vec3Like;
  readonly radius: ResourceMergeRadius;
  readonly members: Map<string, Vec3Like>;
  readonly legacySiblings: Set<string>;
  offsetsB64: string;
  offsetsDirty: boolean;
  /** Unset until the current membership has reached the FactStore. */
  lastPersistedAt?: number;
  observedAt: number;
  source: FactGoneEvidence["source"];
}

interface ResourceProjection {
  readonly id: string;
  readonly dim: string;
  readonly label: string;
  readonly coordinates: readonly [number, number, number];
  readonly observedAt: number;
  readonly sessionId: string | undefined;
  readonly approximateRadius?: 6 | 16;
  readonly observedCount?: number;
  readonly patchCount?: number;
  readonly span?: readonly [number, number, number];
  readonly note?: string;
}

function squaredDistance(a: Vec3Like, b: Vec3Like): number {
  return (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;
}

function cellKey(dim: string, { x, y, z }: Vec3Like): string {
  return `${dim}:${x},${y},${z}`;
}

function bucketKey(dim: string, label: string, x: number, y: number, z: number): string {
  return `${dim}|${label}|${x},${y},${z}`;
}

type ResourceEvidence = Pick<ResourceAnchorFact, "observedAt" | "source" | "revoked" | "revokedAt">;

/** Groups confirmed resource cells around durable, fixed FactStore pivots. */
export class ResourcePatchIndex {
  private readonly entries = new Map<string, Set<PatchEntry>>();
  private readonly buckets = new Map<string, Set<PatchEntry>>();
  private readonly cells = new Map<string, PatchEntry>();
  // An undefined value reserves the id until the first write at the end of the batch.
  private readonly usedIds = new Map<string, ResourceEvidence | undefined>();
  private readonly keyOwners = new Map<string, string>();

  private readonly worldId: string;

  constructor(worldId: string) {
    this.worldId = worldId;
  }

  hasTrackedCell(key: string): boolean {
    return this.cells.has(key);
  }

  trackedLabel(key: string): string | undefined {
    return this.cells.get(key)?.label;
  }

  seed(facts: FactStore): void {
    this.entries.clear();
    this.buckets.clear();
    this.cells.clear();
    this.usedIds.clear();
    this.keyOwners.clear();
    const active: ResourceAnchorFact[] = [];
    let after: string | undefined;
    do {
      const page = facts.resources({ worldId: this.worldId, includeGone: true, limit: 500, after });
      for (const record of page.items) {
        const { id, dim, label, sourceCell, revoked } = record;
        this.remember(record);
        this.keyOwners.set(`${cellKey(dim, sourceCell)}:${label}`, id);
        if (!revoked && isResourceAnchorBlock(label, dim)) active.push(record);
      }
      after = page.nextAfter;
    } while (after !== undefined);

    active.sort((a, b) => a.observedAt - b.observedAt || a.id.localeCompare(b.id));
    for (const { id, dim, label, sourceCell: pivot, source, observedAt, hostData } of active) {
      const radius = resourceMergeRadius(label);
      const offsets = radius > 0 && hostData?.patchVersion === 1
        ? unpackPatchOffsets(pivot, hostData.offsetsB64)
        : null;
      const members = offsets?.every((pos) => squaredDistance(pos, pivot) <= radius ** 2) ? offsets : null;
      const legacyPatch = members === null ? this.nearest(dim, label, pivot, radius) : undefined;
      if (legacyPatch !== undefined) {
        legacyPatch.legacySiblings.add(id);
        this.addMember(legacyPatch, pivot);
        legacyPatch.observedAt = observedAt;
        legacyPatch.source = source;
      } else {
        const entry = this.register(id, dim, label, pivot, radius, { observedAt, source });
        for (const pos of members ?? [pivot]) this.addMember(entry, pos);
        if (members !== null || radius === 0) entry.lastPersistedAt = observedAt;
      }
    }
  }

  syncBatch(facts: FactStore, observations: readonly ResourceCellSyncInput[]): void {
    const updates = new Map<string, PatchEntry>();
    const revocations = new Map<string, FactGoneEvidence>();
    for (const obs of observations) {
      const { dim, pos, rawName, observedAt, source } = obs;
      const key = cellKey(dim, pos);
      const existing = this.cells.get(key);
      if (existing !== undefined && (!obs.isResource || existing.label !== rawName)) {
        this.cells.delete(key);
        existing.members.delete(key);
        existing.offsetsDirty = true;
        if (existing.members.size > 0) {
          existing.lastPersistedAt = undefined;
          updates.set(existing.backingId, existing);
        } else {
          this.unregister(existing);
          updates.delete(existing.backingId);
          revocations.set(existing.backingId, { observedAt, source });
          for (const id of existing.legacySiblings) revocations.set(id, { observedAt, source });
        }
      }

      if (!obs.isResource || !obs.mayIndexAnchor) continue;
      const radius = resourceMergeRadius(rawName);
      let entry = this.cells.get(key) ?? this.nearest(dim, rawName, pos, radius);
      if (entry === undefined) {
        const canonicalKey = `${key}:${rawName}`;
        let id = this.keyOwners.get(canonicalKey);
        if (id === undefined) {
          const baseId = `resource:${canonicalKey}`;
          id = baseId;
          for (let suffix = 1; this.usedIds.has(id); suffix++) id = `${baseId}:${suffix}`;
          this.usedIds.set(id, undefined);
          this.keyOwners.set(canonicalKey, id);
        }
        const stored = this.usedIds.get(id);
        // A facts-only restore can have newer evidence than the loaded voxel cells.
        if (stored?.revoked && observedAt <= Math.max(stored.observedAt, stored.revokedAt ?? stored.observedAt)) {
          continue;
        }
        entry = this.register(id, dim, rawName, pos, radius, { observedAt, source });
      }
      if (!entry.members.has(key)) {
        this.addMember(entry, pos);
        updates.set(entry.backingId, entry);
      }
      if (observedAt >= entry.observedAt) {
        entry.observedAt = observedAt;
        entry.source = source;
        updates.set(entry.backingId, entry);
      }
    }

    for (const entry of updates.values()) {
      const previous = this.usedIds.get(entry.backingId);
      const { source, observedAt, lastPersistedAt } = entry;
      if (
        lastPersistedAt !== undefined && observedAt - lastPersistedAt < RESOURCE_REFRESH_INTERVAL_MS &&
        previous !== undefined && source.source === previous.source.source &&
        source.sessionId === previous.source.sessionId &&
        (source.observationIds === previous.source.observationIds ||
          isDeepStrictEqual(source.observationIds, previous.source.observationIds))
      ) {
        // Keep the completed batch's evidence time for a subsequent revocation, even between writes.
        previous.observedAt = Math.max(previous.observedAt, observedAt);
        continue;
      }
      try {
        if (entry.radius > 0 && entry.offsetsDirty) {
          entry.offsetsB64 = packPatchOffsets(entry.pivot, entry.members.values());
          entry.offsetsDirty = false;
        }
        const hostData = entry.radius === 0 ? undefined : {
          patchVersion: 1,
          mergeRadius: entry.radius,
          count: entry.members.size,
          offsetsB64: entry.offsetsB64,
        };
        const { outcome, record } = facts.upsertResource({
          id: entry.backingId,
          worldId: this.worldId,
          dim: entry.dim,
          label: entry.label,
          sourceCell: entry.pivot,
          observedAt,
          // The FactStore keeps the first provenance at a timestamp, including a deferred refresh.
          source: previous?.observedAt === observedAt ? previous.source : source,
          revoked: false,
          ...(hostData === undefined ? {} : { hostData }),
        });
        this.remember(record);
        if (hostData !== undefined && (outcome === "duplicate" || outcome === "conflict")) {
          facts.updateHostData("resource", entry.backingId, hostData);
        }
        entry.lastPersistedAt = record.observedAt;
      } catch {
        // Semantic indexing must never break voxel ingestion.
        entry.lastPersistedAt = undefined;
        continue;
      }
      for (const id of entry.legacySiblings) {
        // Retire the old row only after the replacement roster is stored.
        const { observedAt, source } = this.usedIds.get(id)!;
        revocations.set(id, { observedAt, source });
      }
      entry.legacySiblings.clear();
    }
    for (const [id, evidence] of revocations) {
      const stored = this.usedIds.get(id);
      if (stored === undefined || updates.has(id)) continue;
      try {
        // A final removal can arrive after a newer removal at another member.
        const observedAt = Math.max(stored.observedAt, evidence.observedAt);
        this.remember(facts.revokeResource(id, { ...evidence, observedAt }).record);
      } catch {
        // Semantic indexing must never break voxel ingestion.
      }
    }
  }

  projectDimension(dim: string, center?: readonly number[]): ResourceProjection[] {
    return Array.from(this.entries.get(dim) ?? [], (entry) => {
      const { backingId: id, label, radius, pivot, members, observedAt, source } = entry;
      const base = { id, dim, label, observedAt, sessionId: source.sessionId };
      if (radius === 0) {
        return { ...base, coordinates: Object.freeze([pivot.x, pivot.y, pivot.z] as const), observedCount: 1 };
      }

      let closest = members.values().next().value!;
      let minX = closest.x, minY = closest.y, minZ = closest.z;
      let maxX = closest.x, maxY = closest.y, maxZ = closest.z;
      for (const { x, y, z } of members.values()) {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        minZ = Math.min(minZ, z);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
        maxZ = Math.max(maxZ, z);
      }
      const span = Object.freeze([maxX - minX + 1, maxY - minY + 1, maxZ - minZ + 1] as const);
      const target = center === undefined
        ? { x: (minX + maxX) / 2, y: (minY + maxY) / 2, z: (minZ + maxZ) / 2 }
        : { x: center[0]! - 0.5, y: center[1]! - 0.5, z: center[2]! - 0.5 };
      const compareDistance = (a: Vec3Like, b: Vec3Like) => {
        const distanceOrder = squaredDistance(a, target) - squaredDistance(b, target);
        return distanceOrder === 0 ? a.x - b.x || a.y - b.y || a.z - b.z : distanceOrder;
      };
      const count = members.size;
      const slopedStairs = label.endsWith("_stairs") && count >= 2 && maxY - minY >= 2;
      let bottom: Vec3Like | undefined;
      let top: Vec3Like | undefined;
      for (const member of members.values()) {
        if (compareDistance(member, closest) < 0) closest = member;
        if (!slopedStairs) continue;
        if (member.y === minY && (bottom === undefined || compareDistance(member, bottom) < 0)) bottom = member;
        if (member.y === maxY && (top === undefined || compareDistance(member, top) < 0)) top = member;
      }
      const stairEndpoints = bottom === undefined || top === undefined ? ""
        : `stairEndpoints: bottom=(${bottom.x},${bottom.y},${bottom.z}) -> top=(${top.x},${top.y},${top.z}); `;
      const kind = label === "open_water" ? "open water body" : radius === 16 ? "resource patch" : "vein/cluster";
      const offset = center !== undefined && center.length >= 3
        ? formatRelativeBlockOffset(
            closest.x + 0.5 - center[0]!,
            closest.z + 0.5 - center[2]!,
            closest.y - Math.floor(center[1]!),
          )
        : "";
      const relTag = offset === "" ? "" : `, ${offset}`;
      const description = count === 1
        ? `R=${radius}m area: only 1 observed cell (span 1x1x1m${relTag} — isolated single block observed so far, NOT a multi-block ${kind})`
        : `R=${radius}m approximate ${kind} (y=${minY === maxY ? minY : `${minY}..${maxY}`}, ~${count} observed ${label === "open_water" ? "surface cells" : "cells"}, span ${span[0]}x${span[1]}x${span[2]}m${relTag})`;
      const sampleHint = label === "open_water"
        ? `area reference only — samplePosition=(${closest.x},${closest.y},${closest.z}) is the closest remembered water surface cell (usable with move.travel_to reach-block or arrival.allowFrontier: true; verify live on arrival)`
        : `area reference only — samplePosition=(${closest.x},${closest.y},${closest.z}) is the closest remembered member block (usable with move.travel_to reach-block or arrival.allowFrontier: true; verify live before block.mine)`;
      return {
        ...base,
        coordinates: Object.freeze([closest.x, closest.y, closest.z] as const),
        approximateRadius: radius,
        observedCount: count,
        patchCount: count,
        span,
        note: `${description}; ${stairEndpoints}${sampleHint}`,
      };
    });
  }

  private remember({ id, observedAt, source, revoked, revokedAt }: ResourceAnchorFact): void {
    this.usedIds.set(id, { observedAt, source, revoked, revokedAt });
  }

  private register(
    backingId: string, dim: string, label: string, pivot: Vec3Like, radius: ResourceMergeRadius,
    { observedAt, source }: FactGoneEvidence,
  ): PatchEntry {
    const entry: PatchEntry = {
      backingId, dim, label, pivot, radius, observedAt, source,
      members: new Map(), legacySiblings: new Set(), offsetsB64: "", offsetsDirty: false,
    };
    let entries = this.entries.get(dim);
    if (entries === undefined) this.entries.set(dim, entries = new Set());
    entries.add(entry);
    if (radius > 0) {
      const key = bucketKey(dim, label, Math.floor(pivot.x / BUCKET_SIZE), Math.floor(pivot.y / BUCKET_SIZE), Math.floor(pivot.z / BUCKET_SIZE));
      let bucket = this.buckets.get(key);
      if (bucket === undefined) this.buckets.set(key, bucket = new Set());
      bucket.add(entry);
    }
    return entry;
  }

  private unregister(entry: PatchEntry): void {
    const { dim, label, pivot, radius } = entry;
    const entries = this.entries.get(dim)!;
    entries.delete(entry);
    if (entries.size === 0) this.entries.delete(dim);
    if (radius > 0) {
      const key = bucketKey(dim, label, Math.floor(pivot.x / BUCKET_SIZE), Math.floor(pivot.y / BUCKET_SIZE), Math.floor(pivot.z / BUCKET_SIZE));
      const bucket = this.buckets.get(key)!;
      bucket.delete(entry);
      if (bucket.size === 0) this.buckets.delete(key);
    }
  }

  private addMember(entry: PatchEntry, pos: Vec3Like): void {
    const key = cellKey(entry.dim, pos);
    entry.members.set(key, pos);
    entry.offsetsDirty = true;
    entry.lastPersistedAt = undefined;
    this.cells.set(key, entry);
  }

  private nearest(dim: string, label: string, pos: Vec3Like, radius: ResourceMergeRadius): PatchEntry | undefined {
    if (radius === 0) return undefined;
    const bx = Math.floor(pos.x / BUCKET_SIZE);
    const by = Math.floor(pos.y / BUCKET_SIZE);
    const bz = Math.floor(pos.z / BUCKET_SIZE);
    let nearest: PatchEntry | undefined;
    let distance = radius ** 2;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = this.buckets.get(bucketKey(dim, label, bx + dx, by + dy, bz + dz));
          if (bucket === undefined) continue;
          for (const entry of bucket) {
            if (entry.members.size >= MAX_PATCH_MEMBERS) continue;
            const nextDistance = squaredDistance(pos, entry.pivot);
            // The original pivot still owns the canonical key after being mined.
            // Keep a slot available so it can rejoin under the same backing id.
            if (entry.members.size === MAX_PATCH_MEMBERS - 1 && nextDistance !== 0 &&
                !entry.members.has(cellKey(entry.dim, entry.pivot))) continue;
            if (nextDistance < distance ||
                (nextDistance === distance && (nearest === undefined || entry.backingId < nearest.backingId))) {
              nearest = entry;
              distance = nextDistance;
            }
          }
        }
      }
    }
    return nearest;
  }
}
