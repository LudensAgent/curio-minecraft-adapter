import type { MinecraftBlockPosition } from "../index.ts";
import { CROP_MAX_AGE } from "../perception/blocks.ts";

export const MAX_RECENT_QUERIED_RESOURCES = 5;

const GENERIC_RESOURCE_QUERY_RE = /^(?:resource|resources|all)$/i;

export interface MinecraftRecentlyQueriedResource {
  readonly dim: string;
  readonly label: string;
  readonly id: string;
  readonly position: MinecraftBlockPosition;
  readonly observedCount: number;
  readonly queriedAt: number;
}

export interface RecentQueriedResourceCandidate {
  readonly id: string;
  readonly label: string;
  readonly coordinates: readonly [number, number, number];
  readonly observedCount?: number;
  readonly patchCount?: number;
}

export interface RecentQueriedResourceStore {
  recordMatches(
    dim: string,
    matches: readonly RecentQueriedResourceCandidate[],
    queriedAt: number
  ): boolean;
  reconcileAndRead(
    projectDimension: (dim: string) => readonly RecentQueriedResourceCandidate[],
    limit?: number
  ): {
    readonly entries: readonly MinecraftRecentlyQueriedResource[];
    readonly changed: boolean;
  };
  snapshot(limit?: number): readonly MinecraftRecentlyQueriedResource[];
  clear(): void;
  serialize(worldId: string): string;
  load(rawJson: string, worldId: string): void;
}

export function isRecordableResourceQuery(
  strippedQuery: string | undefined
): boolean {
  if (strippedQuery === undefined) return false;
  const trimmed = strippedQuery.trim();
  return trimmed.length > 0 && !GENERIC_RESOURCE_QUERY_RE.test(trimmed);
}

function toBlockPosition(
  coordinates: readonly [number, number, number]
): MinecraftBlockPosition {
  return Object.freeze({
    x: Math.floor(coordinates[0]),
    y: Math.floor(coordinates[1]),
    z: Math.floor(coordinates[2]),
  });
}

function normalizedObservedCount(
  candidate: Pick<RecentQueriedResourceCandidate, "observedCount" | "patchCount">
): number {
  const raw = candidate.observedCount ?? candidate.patchCount ?? 1;
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
}

function entriesEqual(
  left: readonly MinecraftRecentlyQueriedResource[],
  right: readonly MinecraftRecentlyQueriedResource[]
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.dim !== b.dim ||
      a.label !== b.label ||
      a.id !== b.id ||
      a.position.x !== b.position.x ||
      a.position.y !== b.position.y ||
      a.position.z !== b.position.z ||
      a.observedCount !== b.observedCount ||
      a.queriedAt !== b.queriedAt
    ) {
      return false;
    }
  }
  return true;
}

function distanceSq(a: MinecraftBlockPosition, b: MinecraftBlockPosition): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return dx * dx + dy * dy + dz * dz;
}

function freezeEntry(
  entry: MinecraftRecentlyQueriedResource
): MinecraftRecentlyQueriedResource {
  return Object.freeze({
    dim: entry.dim,
    label: entry.label,
    id: entry.id,
    position: Object.freeze({
      x: entry.position.x,
      y: entry.position.y,
      z: entry.position.z,
    }),
    observedCount: entry.observedCount,
    queriedAt: entry.queriedAt,
  });
}

export function createRecentQueriedResourceStore(
  capacity = MAX_RECENT_QUERIED_RESOURCES
): RecentQueriedResourceStore {
  const maxEntries = Math.max(1, Math.floor(capacity));
  let entries: MinecraftRecentlyQueriedResource[] = [];

  return {
    recordMatches(dim, matches, queriedAt) {
      if (dim.length === 0 || matches.length === 0) return false;
      const timestamp = Number.isFinite(queriedAt) ? Math.floor(queriedAt) : Date.now();
      const promoted: MinecraftRecentlyQueriedResource[] = [];
      const seenKeys = new Set<string>();
      for (const match of matches) {
        if (match.label.length === 0 || match.id.length === 0) continue;
        const key = `${dim}\0${match.label}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        promoted.push(
          freezeEntry({
            dim,
            label: match.label,
            id: match.id,
            position: toBlockPosition(match.coordinates),
            observedCount: normalizedObservedCount(match),
            queriedAt: timestamp,
          })
        );
        if (promoted.length >= maxEntries) break;
      }
      if (promoted.length === 0) return false;

      const remaining = entries.filter(
        (existing) => !seenKeys.has(`${existing.dim}\0${existing.label}`)
      );
      const next = [...promoted, ...remaining].slice(0, maxEntries);
      if (entriesEqual(entries, next)) return false;
      entries = next;
      return true;
    },

    reconcileAndRead(projectDimension, limit = maxEntries) {
      const capped = Math.max(0, Math.min(maxEntries, Math.floor(limit)));
      if (entries.length === 0) {
        return { entries: Object.freeze([]), changed: false };
      }
      const projectedByDim = new Map<
        string,
        readonly RecentQueriedResourceCandidate[]
      >();
      const readDim = (dim: string): readonly RecentQueriedResourceCandidate[] => {
        let list = projectedByDim.get(dim);
        if (list === undefined) {
          list = projectDimension(dim);
          projectedByDim.set(dim, list);
        }
        return list;
      };

      const next: MinecraftRecentlyQueriedResource[] = [];
      for (const entry of entries) {
        const livePatches = readDim(entry.dim);
        let resolved = livePatches.find((patch) => patch.id === entry.id);
        if (resolved === undefined) {
          let bestDist = Number.POSITIVE_INFINITY;
          let bestCount = -1;
          for (const patch of livePatches) {
            if (patch.label !== entry.label) continue;
            const pos = toBlockPosition(patch.coordinates);
            const dist = distanceSq(entry.position, pos);
            const count = normalizedObservedCount(patch);
            if (
              resolved === undefined ||
              dist < bestDist ||
              (dist === bestDist && count > bestCount) ||
              (dist === bestDist && count === bestCount && patch.id < resolved.id)
            ) {
              resolved = patch;
              bestDist = dist;
              bestCount = count;
            }
          }
        }
        if (resolved === undefined) continue;
        next.push(
          freezeEntry({
            dim: entry.dim,
            label: entry.label,
            id: resolved.id,
            position: toBlockPosition(resolved.coordinates),
            observedCount: normalizedObservedCount(resolved),
            queriedAt: entry.queriedAt,
          })
        );
      }

      const changed = !entriesEqual(entries, next);
      if (changed) {
        entries = next;
      }
      return {
        entries: Object.freeze(entries.slice(0, capped)),
        changed,
      };
    },

    snapshot(limit = maxEntries) {
      const capped = Math.max(0, Math.min(maxEntries, Math.floor(limit)));
      return Object.freeze(entries.slice(0, capped));
    },

    clear() {
      entries = [];
    },

    serialize(worldId) {
      return JSON.stringify({
        version: 1,
        worldId,
        entries,
      });
    },

    load(rawJson, worldId) {
      entries = [];
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        return;
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        (parsed as { readonly version?: unknown }).version !== 1 ||
        (parsed as { readonly worldId?: unknown }).worldId !== worldId
      ) {
        return;
      }
      const rawEntries = (parsed as { readonly entries?: unknown }).entries;
      if (!Array.isArray(rawEntries)) return;
      const seen = new Set<string>();
      const loaded: MinecraftRecentlyQueriedResource[] = [];
      for (const item of rawEntries) {
        if (typeof item !== "object" || item === null) continue;
        const rec = item as Record<string, unknown>;
        const pos = rec.position as Record<string, unknown> | undefined;
        if (
          typeof rec.dim !== "string" ||
          rec.dim.length === 0 ||
          typeof rec.label !== "string" ||
          rec.label.length === 0 ||
          typeof rec.id !== "string" ||
          rec.id.length === 0 ||
          typeof pos !== "object" ||
          pos === null ||
          typeof pos.x !== "number" ||
          !Number.isFinite(pos.x) ||
          typeof pos.y !== "number" ||
          !Number.isFinite(pos.y) ||
          typeof pos.z !== "number" ||
          !Number.isFinite(pos.z) ||
          typeof rec.observedCount !== "number" ||
          !Number.isFinite(rec.observedCount) ||
          rec.observedCount < 1 ||
          typeof rec.queriedAt !== "number" ||
          !Number.isFinite(rec.queriedAt)
        ) {
          continue;
        }
        const key = `${rec.dim}\0${rec.label}`;
        if (seen.has(key)) continue;
        seen.add(key);
        loaded.push(
          freezeEntry({
            dim: rec.dim,
            label: rec.label,
            id: rec.id,
            position: {
              x: Math.floor(pos.x),
              y: Math.floor(pos.y),
              z: Math.floor(pos.z),
            },
            observedCount: Math.floor(rec.observedCount),
            queriedAt: Math.floor(rec.queriedAt),
          })
        );
        if (loaded.length >= maxEntries) break;
      }
      entries = loaded;
    },
  };
}

export function formatRecentlyQueriedResourcesObservation(
  entries: readonly MinecraftRecentlyQueriedResource[]
): string | null {
  if (entries.length === 0) return null;
  const formatted = entries.map(
    ({ label, dim, position: { x, y, z }, observedCount }) => {
      const bare = label.toLowerCase().replace(/^minecraft:/, "");
      const cropNote = Object.hasOwn(CROP_MAX_AGE, bare) ? ", crop; maturity unverified" : "";
      return `${label} [${dim}]@(${x},${y},${z}) (x${observedCount}${cropNote})`;
    }
  );
  return `Recently queried resources (newest first, max ${MAX_RECENT_QUERIED_RESOURCES}): ${formatted.join("; ")}`;
}
