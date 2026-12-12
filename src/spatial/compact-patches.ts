import { linkSync, mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import Database from "better-sqlite3";
import type { FactStore, ResourceAnchorFact, Vec3Like } from "@ludensagent/minecraft-3d-memory";
import { openSpatialSession, PersistenceError } from "@ludensagent/minecraft-3d-memory/storage/sqlite";

import { DEFAULT_SPATIAL_SNAPSHOT_LIMITS } from "./memory.ts";
import { MAX_PATCH_MEMBERS, packPatchOffsets, unpackPatchOffsets } from "./resource-patches.ts";
import { isResourceAnchorBlock, resourceMergeRadius } from "./semantics.ts";

interface SpatialDatabaseWorld {
  readonly worldId: string;
  readonly gameVersion: string;
}

interface CompactionCounts {
  activeBefore: number;
  activeAfter: number;
  invalidRevoked: number;
  siblingsFolded: number;
  patchesUpdated: number;
  alreadyCompactedPatches: number;
  exactKept: number;
}

export interface SpatialResourceCompactionWorldReport extends Readonly<CompactionCounts> {
  readonly worldId: string;
  readonly invalidRevokedByLabel: Readonly<Record<string, number>>;
  readonly byDimension: Readonly<Record<string, Readonly<CompactionCounts>>>;
  readonly byLabel: readonly {
    readonly label: string;
    readonly activeBefore: number;
    readonly activeAfter: number;
  }[];
}

export interface SpatialDatabaseCompactionReport {
  readonly databasePath: string;
  readonly mode: "dry-run" | "apply";
  readonly backupPath?: string;
  readonly worlds: readonly SpatialResourceCompactionWorldReport[];
}

interface SpatialDatabaseCompactionOptions {
  readonly databasePath: string;
  readonly apply?: boolean;
  readonly backup?: boolean;
  readonly backupPath?: string;
  readonly nowMs?: number;
}

function readWorlds(db: Database.Database) {
  const tables = new Set(db.prepare<[], string>(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  ).pluck().all());
  const sources = ["fact_domain", "fact_resources"].filter((table) => tables.has(table));
  const worlds = sources.length === 0 ? [] : db.prepare<[], { world_id: string }>(
    sources.map((table) => `SELECT DISTINCT world_id FROM ${table}`).join(" UNION ") + " ORDER BY world_id",
  ).all();
  const latest = tables.has("checkpoints") ? db.prepare<[string], { game_version: string | null }>(
    "SELECT game_version FROM checkpoints WHERE world_id = ? ORDER BY seq DESC LIMIT 1",
  ) : undefined;
  return {
    hasResources: tables.has("fact_resources"),
    worlds: worlds.map(({ world_id: worldId }) => ({
      worldId,
      gameVersion: latest?.get(worldId)?.game_version ?? "1.20.1",
    })),
  };
}

export function discoverSpatialDatabaseWorlds(databasePath: string): readonly SpatialDatabaseWorld[] {
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    return db.transaction(() => readWorlds(db).worlds)();
  } finally {
    db.close();
  }
}

type ActiveAnchor = Pick<ResourceAnchorFact, "id" | "dim" | "label" | "sourceCell" | "observedAt">;

interface Patch<Anchor extends ActiveAnchor> {
  readonly backing: Anchor;
  readonly radius: 6 | 16;
  readonly members: Map<string, Vec3Like>;
  readonly siblings: Anchor[];
  latest: Anchor;
}

const BUCKET_SIZE = 16;
const TOP_LABEL_LIMIT = 15;

function squaredDistance(a: Vec3Like, b: Vec3Like): number {
  return (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;
}

function cellKey({ x, y, z }: Vec3Like): string {
  return `${x},${y},${z}`;
}

function makeCounts(): CompactionCounts {
  return {
    activeBefore: 0, activeAfter: 0, invalidRevoked: 0, siblingsFolded: 0,
    patchesUpdated: 0, alreadyCompactedPatches: 0, exactKept: 0,
  };
}

function planResources<Anchor extends ActiveAnchor>(
  active: Anchor[], worldId: string, patchOffsets: (anchor: Anchor) => unknown,
) {
  const invalid: Anchor[] = [];
  const changed = new Set<Patch<Anchor>>();
  const dimensions = new Map<string, CompactionCounts>();
  const labels = new Map<string, { label: string; activeBefore: number; activeAfter: number }>();
  const invalidLabels = new Map<string, number>();
  const groups = new Map<string, Map<string, Patch<Anchor>[]>>();

  for (const anchor of active.sort((a, b) => a.observedAt - b.observedAt || a.id.localeCompare(b.id))) {
    const { dim, label, sourceCell: pivot } = anchor;
    let counts = dimensions.get(dim);
    if (counts === undefined) dimensions.set(dim, counts = makeCounts());
    let labelCounts = labels.get(label);
    if (labelCounts === undefined) labels.set(label, labelCounts = { label, activeBefore: 0, activeAfter: 0 });
    counts.activeBefore++;
    labelCounts.activeBefore++;

    if (!isResourceAnchorBlock(label, dim)) {
      counts.invalidRevoked++;
      invalidLabels.set(label, (invalidLabels.get(label) ?? 0) + 1);
      invalid.push(anchor);
      continue;
    }
    const radius = resourceMergeRadius(label);
    if (radius === 0) {
      counts.exactKept++;
      counts.activeAfter++;
      labelCounts.activeAfter++;
      continue;
    }

    const groupKey = JSON.stringify([dim, label]);
    let buckets = groups.get(groupKey);
    if (buckets === undefined) groups.set(groupKey, buckets = new Map());
    const bx = Math.floor(pivot.x / BUCKET_SIZE);
    const by = Math.floor(pivot.y / BUCKET_SIZE);
    const bz = Math.floor(pivot.z / BUCKET_SIZE);
    const offsets = unpackPatchOffsets(pivot, patchOffsets(anchor));
    const existing = offsets !== null && offsets.every((pos) => squaredDistance(pos, pivot) <= radius ** 2);
    let nearest: Patch<Anchor> | undefined;
    if (!existing) {
      let distance = radius ** 2;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const bucket = buckets.get(`${bx + dx},${by + dy},${bz + dz}`);
            if (bucket === undefined) continue;
            for (const candidate of bucket) {
              if (candidate.members.size >= MAX_PATCH_MEMBERS) continue;
              const candidatePivot = candidate.backing.sourceCell;
              const nextDistance = squaredDistance(pivot, candidatePivot);
              // The persisted codec can only represent integer offsets from a pivot.
              if (![pivot.x - candidatePivot.x, pivot.y - candidatePivot.y, pivot.z - candidatePivot.z]
                .every(Number.isInteger)) continue;
              // Reserve the original pivot's slot when mining has removed it.
              if (candidate.members.size === MAX_PATCH_MEMBERS - 1 && nextDistance !== 0 &&
                  !candidate.members.has(cellKey(candidatePivot))) continue;
              if (nextDistance < distance ||
                  (nextDistance === distance && (nearest === undefined || candidate.backing.id < nearest.backing.id))) {
                nearest = candidate;
                distance = nextDistance;
              }
            }
          }
        }
      }
    }

    if (nearest !== undefined) {
      counts.siblingsFolded++;
      if (!changed.has(nearest)) {
        counts.alreadyCompactedPatches--;
        counts.patchesUpdated++;
        changed.add(nearest);
      }
      nearest.members.set(cellKey(pivot), pivot);
      nearest.siblings.push(anchor);
      nearest.latest = anchor;
      continue;
    }

    const patch: Patch<Anchor> = {
      backing: anchor, radius,
      members: new Map((existing ? offsets : [pivot]).map((pos) => [cellKey(pos), pos])),
      siblings: [],
      latest: anchor,
    };
    const key = `${bx},${by},${bz}`;
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [patch]);
    else bucket.push(patch);
    counts.activeAfter++;
    labelCounts.activeAfter++;
    if (existing) {
      counts.alreadyCompactedPatches++;
    } else {
      counts.patchesUpdated++;
      changed.add(patch);
    }
  }

  const totals = makeCounts();
  for (const counts of dimensions.values()) {
    for (const key of Object.keys(totals) as (keyof CompactionCounts)[]) totals[key] += counts[key];
  }
  const report: SpatialResourceCompactionWorldReport = {
    worldId, ...totals,
    invalidRevokedByLabel: Object.fromEntries(invalidLabels),
    byDimension: Object.fromEntries(dimensions),
    byLabel: [...labels.values()].sort((a, b) =>
      b.activeBefore - a.activeBefore || a.label.localeCompare(b.label)
    ).slice(0, TOP_LABEL_LIMIT),
  };
  return { report, invalid, changed };
}

/** Update one world's resources in memory. The caller owns the checkpoint. */
export function compactFactStoreResources(
  facts: FactStore, worldId: string, nowMs = Date.now(),
): SpatialResourceCompactionWorldReport {
  const active: ResourceAnchorFact[] = [];
  let after: string | undefined;
  do {
    const page = facts.resources({ worldId, includeGone: true, limit: 500, after });
    for (const anchor of page.items) {
      if (!anchor.revoked) active.push(anchor);
    }
    after = page.nextAfter;
  } while (after !== undefined);

  const { report, invalid, changed } = planResources(
    active, worldId, ({ hostData }) => hostData?.patchVersion === 1 ? hostData.offsetsB64 : undefined,
  );
  for (const record of invalid) {
    facts.revokeResource(record.id, {
      observedAt: Math.max(record.observedAt, nowMs), source: record.source,
    });
  }
  for (const { backing, radius, members, siblings, latest } of changed) {
    const hostData = {
      ...backing.hostData,
      patchVersion: 1,
      mergeRadius: radius,
      count: members.size,
      offsetsB64: packPatchOffsets(backing.sourceCell, members.values()),
    };
    const { observedAt, source } = latest;
    const { outcome } = facts.upsertResource({ ...backing, observedAt, source, hostData });
    if (outcome === "duplicate" || outcome === "conflict") {
      facts.updateHostData("resource", backing.id, hostData);
    }
    // Retire siblings only after their cells are recorded on the pivot.
    for (const sibling of siblings) {
      facts.revokeResource(sibling.id, { observedAt: Math.max(sibling.observedAt, observedAt), source });
    }
  }
  return report;
}

interface ActiveResourceRow {
  id: string;
  dim: string;
  label: string;
  x: number;
  y: number;
  z: number;
  observedAt: number;
  offsets: unknown;
}

/** Preview committed resources read-only, or apply offline using the storage session. */
export async function compactSpatialDatabase(
  options: SpatialDatabaseCompactionOptions,
): Promise<SpatialDatabaseCompactionReport> {
  const databasePath = resolve(options.databasePath);
  if (options.apply !== true) {
    const db = new Database(databasePath, { readonly: true, fileMustExist: true });
    try {
      const worlds = db.transaction(() => {
        const { worlds, hasResources } = readWorlds(db);
        const resources = hasResources ? db.prepare<[string], ActiveResourceRow>(`
          SELECT id, dim, label, source_x AS x, source_y AS y, source_z AS z, observed_at AS observedAt,
            CASE WHEN json_type(payload, '$.hostData.patchVersion') IN ('integer', 'real')
                AND json_extract(payload, '$.hostData.patchVersion') = 1
              THEN json_extract(payload, '$.hostData.offsetsB64')
            END AS offsets
          FROM fact_resources WHERE world_id = ? AND revoked = 0
        `) : undefined;
        return worlds.map(({ worldId }) => {
          const active = resources?.all(worldId).map(({ x, y, z, ...row }) => ({
            ...row, sourceCell: { x, y, z },
          })) ?? [];
          return planResources(active, worldId, ({ offsets }) => offsets).report;
        });
      })();
      return { databasePath, mode: "dry-run", worlds };
    } finally {
      db.close();
    }
  }

  const worlds: SpatialResourceCompactionWorldReport[] = [];

  let backupPath: string | undefined;
  try {
    const discovered = discoverSpatialDatabaseWorlds(databasePath);
    if (discovered.length === 0) return { databasePath, mode: "apply", worlds };

    const probe = new Database(databasePath, { fileMustExist: true, timeout: 0 });
    try {
      // An exclusive WAL connection also detects idle clients holding WAL locks.
      probe.pragma("locking_mode = EXCLUSIVE");
      probe.exec("BEGIN EXCLUSIVE; ROLLBACK");
    } finally {
      probe.close();
    }

    if (options.backup !== false) {
      const destination = resolve(options.backupPath ??
        `${databasePath}.pre-patch-compact-${new Date().toISOString().replace(/[:.]/g, "-")}.bak`);
      const stagingDir = mkdtempSync(join(dirname(destination), ".spatial-backup-"));
      const stagingPath = join(stagingDir, "snapshot.sqlite");
      try {
        const source = new Database(databasePath, { readonly: true, fileMustExist: true });
        try {
          await source.backup(stagingPath);
        } finally {
          source.close();
        }
        // Publish the completed SQLite snapshot without replacing an existing backup.
        linkSync(stagingPath, destination);
        backupPath = destination;
      } finally {
        rmSync(stagingPath, { force: true });
        rmdirSync(stagingDir);
      }
    }

    const nowMs = options.nowMs ?? Date.now();
    for (const { worldId, gameVersion } of discovered) {
      const session = await openSpatialSession({
        databasePath, worldId, gameVersion, voxelLoading: "manual",
        snapshotLimits: DEFAULT_SPATIAL_SNAPSHOT_LIMITS,
      });
      try {
        const report = compactFactStoreResources(session.facts, worldId, nowMs);
        if (report.invalidRevoked + report.siblingsFolded + report.patchesUpdated > 0) {
          const checkpoint = await session.checkpoint();
          if (!checkpoint.factsCommitted) {
            const deferred = checkpoint.factsDeferred;
            throw new Error(`Spatial facts were not committed for world ${worldId}` +
              (deferred === undefined ? "" : ` (${deferred.resourceId}: ${deferred.reason})`));
          }
        }
        worlds.push(report);
      } finally {
        await session.close();
      }
    }
  } catch (error) {
    if (
      (error instanceof Database.SqliteError && /^SQLITE_(BUSY|LOCKED)/.test(error.code)) ||
      (error instanceof PersistenceError && (error.kind === "busy" || /database (?:table )?is locked/i.test(error.message)))
    ) {
      throw new Error(`Spatial database is busy at ${databasePath}. Stop the live session before --apply.`, { cause: error });
    }
    if (backupPath !== undefined && error instanceof Error) {
      throw new Error(`${error.message}. Pre-compaction backup at ${backupPath}`, { cause: error });
    }
    throw error;
  }
  return { databasePath, mode: "apply", worlds, ...(backupPath === undefined ? {} : { backupPath }) };
}
