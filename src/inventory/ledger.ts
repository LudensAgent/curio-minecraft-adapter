/**
 * Host-owned persistent container ledger.
 *
 * Records only containers the Agent actually opened or operated through B07
 * window transactions. Never scans or fabricates contents. Entries loaded from
 * disk from a prior process run are always reported `stale: true` until
 * re-observed in the current session.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout } from "node:timers/promises";

import type {
  MinecraftContainerFact,
  MinecraftObservedItem,
  MinecraftWindowSlotObservation,
} from "./types.ts";

interface LedgerEntry {
  readonly fact: MinecraftContainerFact;
  readonly persistedFromPriorRun: boolean;
}

interface PersistedLedgerFile {
  readonly version: 1;
  readonly entries: readonly MinecraftContainerFact[];
}

export interface MinecraftContainerLedgerConfig {
  readonly filePath?: string;
  readonly staleAfterMs: number;
  readonly worldIdentity: string;
  readonly worldGeneration: string;
}

export interface MinecraftContainerLedger {
  record(fact: MinecraftContainerFact): void;
  readAll(nowMs: number): readonly MinecraftContainerFact[];
  removeAt(dimension: string, position: { readonly x: number; readonly y: number; readonly z: number }): boolean;
  removeMany(
    targets: readonly {
      readonly dimension: string;
      readonly position: { readonly x: number; readonly y: number; readonly z: number };
    }[]
  ): number;
  flush(): void;
}

let writeSeq = 0;
const MAX_RENAME_ATTEMPTS = 3;

function isTransientRenameError(error: unknown): boolean {
  return error instanceof Error && "code" in error &&
    (error.code === "EPERM" || error.code === "EBUSY" || error.code === "EACCES");
}

/** Internal file writer shared by the container and footprint ledgers. */
export function createLedgerFileWriter(filePath: string | undefined, serialize: () => string) {
  let dirty = false;
  let scheduled = false;
  let activeWrite: { path: string; renaming: boolean; superseded: boolean } | undefined;

  async function drain(path: string): Promise<void> {
    try {
      writes: while (scheduled) {
        scheduled = false;
        const write = { path: `${path}.tmp-${process.pid}-${++writeSeq}`, renaming: false, superseded: false };
        activeWrite = write;
        try {
          await Promise.resolve();
          if (write.superseded) continue;
          await mkdir(dirname(path), { recursive: true });
          if (write.superseded) continue;
          scheduled = false;
          dirty = false;
          await writeFile(write.path, serialize(), "utf8");
          for (let attempt = 1; !write.superseded; attempt += 1) {
            write.renaming = true;
            try {
              await rename(write.path, path);
              continue writes;
            } catch (error) {
              if (attempt === MAX_RENAME_ATTEMPTS || !isTransientRenameError(error)) throw error;
            } finally {
              write.renaming = false;
            }
            if (!write.superseded) await setTimeout(10 * attempt);
          }
        } catch {
          // Retry a failed snapshot on a later mutation or flush.
        }
        await rm(write.path, { force: true }).catch(() => {});
        if (!write.superseded) dirty = true;
      }
    } finally {
      activeWrite = undefined;
    }
  }

  return {
    markDirty(schedule: boolean): void {
      if (filePath === undefined) return;
      dirty = true;
      if (!schedule) return;
      scheduled = true;
      if (activeWrite === undefined) void drain(filePath);
    },

    flush(): void {
      if (filePath === undefined || (!dirty && activeWrite?.superseded !== false)) return;
      const tmpPath = `${filePath}.tmp-${process.pid}-${++writeSeq}`;
      try {
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileSync(tmpPath, serialize(), "utf8");
        for (let attempt = 1; ; attempt += 1) {
          try {
            if (activeWrite !== undefined && !activeWrite.superseded) {
              // A submitted rename may complete before this unlink or fail after it.
              // Either way it cannot publish an older snapshot after the sync rename.
              if (activeWrite.renaming) rmSync(activeWrite.path, { force: true });
              activeWrite.superseded = true;
            }
            renameSync(tmpPath, filePath);
            dirty = false;
            scheduled = false;
            return;
          } catch (error) {
            if (attempt === MAX_RENAME_ATTEMPTS || !isTransientRenameError(error)) throw error;
          }
        }
      } catch {
        dirty = true;
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // Preserve best-effort persistence when the filesystem is unavailable.
        }
      }
    },
  };
}

function entryKey(
  worldIdentity: string,
  worldGeneration: string,
  dimension: string,
  position: { readonly x: number; readonly y: number; readonly z: number }
): string {
  return [
    worldIdentity,
    worldGeneration,
    dimension,
    position.x,
    position.y,
    position.z,
  ].join(":");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseObservedItem(raw: unknown): MinecraftObservedItem | null {
  if (raw === null) return null;
  if (!isRecord(raw)) return null;
  if (typeof raw.name !== "string" || raw.name.length === 0) return null;
  if (typeof raw.count !== "number" || !Number.isFinite(raw.count) || raw.count < 0) {
    return null;
  }
  const enchants = Array.isArray(raw.enchants)
    ? Object.freeze(raw.enchants.filter((e): e is string => typeof e === "string"))
    : null;
  const enchantLabels = Array.isArray(raw.enchantLabels)
    ? Object.freeze(raw.enchantLabels.filter((e): e is string => typeof e === "string" && e.length > 0))
    : null;
  return Object.freeze({
    name: raw.name,
    count: raw.count,
    type: typeof raw.type === "number" && Number.isFinite(raw.type) ? raw.type : null,
    metadata:
      typeof raw.metadata === "number" && Number.isFinite(raw.metadata)
        ? raw.metadata
        : null,
    nbtHash: typeof raw.nbtHash === "string" ? raw.nbtHash : null,
    durabilityUsed:
      typeof raw.durabilityUsed === "number" && Number.isFinite(raw.durabilityUsed)
        ? raw.durabilityUsed
        : null,
    maxDurability:
      typeof raw.maxDurability === "number" && Number.isFinite(raw.maxDurability)
        ? raw.maxDurability
        : null,
    customName: typeof raw.customName === "string" ? raw.customName : null,
    ...(typeof raw.potion === "string" && raw.potion.length > 0
      ? { potion: raw.potion }
      : {}),
    enchants,
    ...(enchantLabels !== null && enchantLabels.length > 0 ? { enchantLabels } : {}),
    slot: typeof raw.slot === "number" && Number.isInteger(raw.slot) ? raw.slot : null,
  });
}

function parseSlotObservation(raw: unknown): MinecraftWindowSlotObservation | null {
  if (!isRecord(raw)) return null;
  if (raw.namespace !== "window" && raw.namespace !== "player") return null;
  if (typeof raw.slot !== "number" || !Number.isInteger(raw.slot) || raw.slot < 0) {
    return null;
  }
  const item = raw.item === null ? null : parseObservedItem(raw.item);
  if (raw.item !== null && item === null) return null;
  return Object.freeze({
    namespace: raw.namespace,
    slot: raw.slot,
    item,
  });
}

function parseContainerFact(raw: unknown): MinecraftContainerFact | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.worldIdentity !== "string" ||
    typeof raw.worldGeneration !== "string" ||
    typeof raw.dimension !== "string" ||
    typeof raw.blockName !== "string" ||
    raw.blockName.length === 0 ||
    typeof raw.sourceEpoch !== "number" ||
    !Number.isFinite(raw.sourceEpoch) ||
    typeof raw.observedAt !== "number" ||
    !Number.isFinite(raw.observedAt) ||
    typeof raw.confirmedEmpty !== "boolean" ||
    !isRecord(raw.position) ||
    typeof raw.position.x !== "number" ||
    !Number.isInteger(raw.position.x) ||
    typeof raw.position.y !== "number" ||
    !Number.isInteger(raw.position.y) ||
    typeof raw.position.z !== "number" ||
    !Number.isInteger(raw.position.z) ||
    !Array.isArray(raw.slots)
  ) {
    return null;
  }
  const slots: MinecraftWindowSlotObservation[] = [];
  for (const slotRaw of raw.slots) {
    const parsed = parseSlotObservation(slotRaw);
    if (parsed !== null) slots.push(parsed);
  }
  return Object.freeze({
    worldIdentity: raw.worldIdentity,
    worldGeneration: raw.worldGeneration,
    dimension: raw.dimension,
    sourceEpoch: raw.sourceEpoch,
    position: Object.freeze({
      x: raw.position.x,
      y: raw.position.y,
      z: raw.position.z,
    }),
    blockName: raw.blockName,
    observedAt: raw.observedAt,
    stale: true,
    confirmedEmpty: raw.confirmedEmpty,
    slots: Object.freeze(slots),
  });
}

const FURNACE_SMELT_STALE_MS = 10_000;
const FAST_FURNACE_SMELT_STALE_MS = 5_000;

function effectiveStaleAfterMs(fact: MinecraftContainerFact, defaultStaleAfterMs: number): number {
  const bare = fact.blockName.replace(/^minecraft:/, "").toLowerCase().replace(/^lit_/, "");
  if (bare !== "furnace" && bare !== "blast_furnace" && bare !== "smoker") {
    return defaultStaleAfterMs;
  }
  const hasInput = fact.slots.some(
    (slot) => slot.namespace === "window" && slot.slot === 0 && slot.item !== null && slot.item.count > 0
  );
  if (!hasInput) return defaultStaleAfterMs;
  const smeltWindowMs = bare === "furnace" ? FURNACE_SMELT_STALE_MS : FAST_FURNACE_SMELT_STALE_MS;
  return Math.min(defaultStaleAfterMs, smeltWindowMs);
}

export function createMinecraftContainerLedger(
  config: MinecraftContainerLedgerConfig
): MinecraftContainerLedger {
  const entries = new Map<string, LedgerEntry>();
  const staleAfterMs = config.staleAfterMs;
  const filePath = config.filePath;

  if (filePath !== undefined && existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (isRecord(parsed) && parsed.version === 1 && Array.isArray(parsed.entries)) {
        for (const raw of parsed.entries) {
          const fact = parseContainerFact(raw);
          if (fact === null) continue;
          if (
            fact.worldIdentity !== config.worldIdentity ||
            fact.worldGeneration !== config.worldGeneration
          ) {
            continue;
          }
          const key = entryKey(
            fact.worldIdentity,
            fact.worldGeneration,
            fact.dimension,
            fact.position
          );
          entries.set(key, { fact, persistedFromPriorRun: true });
        }
      }
    } catch {
      // Corrupt or unreadable ledger file never breaks startup; live observations rebuild it.
    }
  }

  const writer = createLedgerFileWriter(filePath, () => {
    const payload: PersistedLedgerFile = {
      version: 1,
      entries: [...entries.values()].map((entry) => entry.fact),
    };
    return `${JSON.stringify(payload, null, 2)}\n`;
  });

  return Object.freeze({
    record(fact: MinecraftContainerFact): void {
      const key = entryKey(
        fact.worldIdentity,
        fact.worldGeneration,
        fact.dimension,
        fact.position
      );
      entries.set(key, {
        fact,
        persistedFromPriorRun: false,
      });
      writer.markDirty(true);
    },

    readAll(nowMs: number): readonly MinecraftContainerFact[] {
      return Object.freeze(
        [...entries.values()].map(({ fact, persistedFromPriorRun }) =>
          Object.freeze({
            ...fact,
            stale:
              persistedFromPriorRun ||
              nowMs - fact.observedAt > effectiveStaleAfterMs(fact, staleAfterMs),
            fromPriorSession: persistedFromPriorRun,
          })
        )
      );
    },

    removeAt(
      dimension: string,
      position: { readonly x: number; readonly y: number; readonly z: number }
    ): boolean {
      const key = entryKey(
        config.worldIdentity,
        config.worldGeneration,
        dimension,
        position
      );
      const removed = entries.delete(key);
      if (removed) writer.markDirty(true);
      return removed;
    },

    removeMany(
      targets: readonly {
        readonly dimension: string;
        readonly position: { readonly x: number; readonly y: number; readonly z: number };
      }[]
    ): number {
      let removedCount = 0;
      for (const target of targets) {
        const key = entryKey(
          config.worldIdentity,
          config.worldGeneration,
          target.dimension,
          target.position
        );
        if (entries.delete(key)) {
          removedCount += 1;
        }
      }
      if (removedCount > 0) writer.markDirty(true);
      return removedCount;
    },

    flush: writer.flush,
  });
}

/**
 * Returns true when an observed live block still matches the container block
 * recorded in the ledger (normalizing `minecraft:` and `lit_` prefixes).
 * A broken (`air`) or replaced (different block type) cell returns false so
 * ghost items from removed containers are never reported.
 */
export function isRememberedContainerStillPresent(
  recordedBlockName: string,
  observedBlockName: string
): boolean {
  const rec = recordedBlockName.replace(/^minecraft:/, "").toLowerCase();
  const obs = observedBlockName.replace(/^minecraft:/, "").toLowerCase();
  if (rec === obs) return true;
  return rec.replace(/^lit_/, "") === obs.replace(/^lit_/, "");
}

/**
 * Reconciles remembered containers in the current dimension against currently
 * loaded blocks and prunes any entry whose block was observed as broken or
 * replaced. Unloaded chunks (`status !== "observed"`) are never pruned.
 */
export function reconcileLoadedContainers(
  ledger: MinecraftContainerLedger,
  facts: readonly MinecraftContainerFact[],
  dimension: string,
  readBlocks: (
    positions: readonly { readonly x: number; readonly y: number; readonly z: number }[]
  ) => {
    readonly facts: readonly { readonly status: string; readonly block: string | null }[];
  }
): number {
  const sameDim = facts.filter((fact) => fact.dimension === dimension);
  if (sameDim.length === 0) return 0;

  const missing: {
    readonly dimension: string;
    readonly position: { readonly x: number; readonly y: number; readonly z: number };
  }[] = [];

  for (let offset = 0; offset < sameDim.length; offset += 32) {
    const chunkFacts = sameDim.slice(offset, offset + 32);
    const read = readBlocks(chunkFacts.map((fact) => fact.position)).facts;
    for (let index = 0; index < chunkFacts.length; index += 1) {
      const observed = read[index];
      if (
        observed?.status === "observed" &&
        observed.block !== null &&
        !isRememberedContainerStillPresent(chunkFacts[index]!.blockName, observed.block)
      ) {
        missing.push({
          dimension: chunkFacts[index]!.dimension,
          position: chunkFacts[index]!.position,
        });
      }
    }
  }

  return missing.length > 0 ? ledger.removeMany(missing) : 0;
}

const MAX_STORAGE_SUMMARY_ITEMS = 16;
const STORAGE_BLOCKS = new Set([
  "chest", "trapped_chest", "ender_chest", "barrel",
  "shulker_box", "hopper", "dispenser", "dropper",
]);

/**
 * Formats a compact, bounded, factual summary of remembered container storage
 * for the ephemeral runtime tail. Reports only previously opened/operated
 * container window slots with honest prior-session provenance; never scans
 * unopened containers or recommends gameplay actions.
 */
export function formatRememberedStorageObservation(
  facts: readonly MinecraftContainerFact[],
  dimension: string
): { readonly summary: string; readonly observedAt: number } | null {
  const sameDim = facts.filter((fact) => fact.dimension === dimension);
  if (sameDim.length === 0) return null;

  const byFreshness = {
    verified: { items: new Map<string, number>(), storageWithSlots: 0, fullStorage: 0 },
    unverified: { items: new Map<string, number>(), storageWithSlots: 0, fullStorage: 0 },
  };
  let nonEmptyContainers = 0;
  let emptyContainers = 0;
  let priorSessionCount = 0;
  let latestObservedAt = 0;

  for (const fact of sameDim) {
    if (fact.observedAt > latestObservedAt) latestObservedAt = fact.observedAt;
    if (fact.fromPriorSession === true) priorSessionCount += 1;
    const group = fact.fromPriorSession || fact.stale ? byFreshness.unverified : byFreshness.verified;
    let observedWindowSlots = 0;
    let occupiedSlots = 0;
    for (const { namespace, item } of fact.slots) {
      if (namespace !== "window") continue;
      observedWindowSlots += 1;
      if (item === null || item.count <= 0) continue;
      occupiedSlots += 1;
      group.items.set(item.name, (group.items.get(item.name) ?? 0) + item.count);
    }
    if (occupiedSlots > 0) {
      nonEmptyContainers += 1;
    } else {
      emptyContainers += 1;
    }
    const blockName = fact.blockName.replace(/^minecraft:/, "");
    if (observedWindowSlots > 0 && (STORAGE_BLOCKS.has(blockName) || blockName.endsWith("_shulker_box"))) {
      group.storageWithSlots += 1;
      if (occupiedSlots === observedWindowSlots) group.fullStorage += 1;
    }
  }

  const otherDimCount = facts.length - sameDim.length;
  const headerDetails: string[] = [
    `${sameDim.length} containers: ${nonEmptyContainers} non-empty, ${emptyContainers} empty`,
  ];
  if (byFreshness.verified.fullStorage > 0 || byFreshness.unverified.fullStorage > 0) {
    const counts = Object.entries(byFreshness)
      .filter(([, group]) => group.storageWithSlots > 0)
      .map(([freshness, group]) => `${group.fullStorage}/${group.storageWithSlots} ${freshness}`);
    headerDetails.push(`storage last seen full (0 free slots): ${counts.join(", ")}`);
  }
  if (priorSessionCount > 0) {
    headerDetails.push(`${priorSessionCount} from prior session`);
  }
  if (otherDimCount > 0) {
    headerDetails.push(`+${otherDimCount} other-dim`);
  }
  const header = `Remembered storage (${dimension}, ${headerDetails.join("; ")})`;
  const verifiedTotals = byFreshness.verified.items;
  const unverifiedTotals = byFreshness.unverified.items;
  const freshnessNote =
    priorSessionCount > 0 && unverifiedTotals.size === 0
      ? "prior-session entries are unverified since restart until re-opened; "
      : "";

  if (verifiedTotals.size === 0 && unverifiedTotals.size === 0) {
    const scopeNote =
      otherDimCount > 0
        ? ` in ${dimension} (${freshnessNote}${otherDimCount} remembered container(s) in other dimensions are omitted here — use inventory.find_item("<name>") or workspace.needs to check cross-dimension stock; inventory.find_item queries only this ledger + backpack, not unopened containers)`
        : ` (${freshnessNote}inventory.find_item queries only this ledger + backpack, not unopened containers)`;
    return Object.freeze({
      summary: `${header}: no stored items recorded${scopeNote}`,
      observedAt: latestObservedAt,
    });
  }

  const formatItems = (totals: Map<string, number>) => {
    const shown = [...totals.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, MAX_STORAGE_SUMMARY_ITEMS)
      .map(([name, count]) => `${name} x${count}`);
    const extraCount = totals.size - shown.length;
    if (extraCount > 0) shown.push(`+${extraCount} more item type(s)`);
    return shown.join(", ");
  };
  const verifiedText = formatItems(verifiedTotals);
  const itemText =
    unverifiedTotals.size > 0
      ? `verified: ${verifiedText || "none"}; unverified (prior_session/stale, re-open to confirm): ${formatItems(unverifiedTotals)}`
      : verifiedText;
  const isTruncated =
    verifiedTotals.size > MAX_STORAGE_SUMMARY_ITEMS ||
    unverifiedTotals.size > MAX_STORAGE_SUMMARY_ITEMS;
  const completenessNote =
    otherDimCount > 0
      ? isTruncated
        ? `${otherDimCount} remembered container(s) in other dimensions are omitted here; `
        : `complete for ${dimension} only; ${otherDimCount} remembered container(s) in other dimensions are omitted here — unlisted items may exist in other dimensions (use inventory.find_item("<name>") or workspace.needs for cross-dimension stock); `
      : isTruncated
        ? ""
        : "complete across remembered containers; unlisted items are 0 in remembered storage; ";

  return Object.freeze({
    summary: `${header}: ${itemText} (${freshnessNote}${completenessNote}inventory.find_item queries this same ledger + backpack, not a live scan — call with "<name>" for coordinates or "*" for per-container breakdown)`,
    observedAt: latestObservedAt,
  });
}
