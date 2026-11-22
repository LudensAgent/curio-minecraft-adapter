/**
 * Host-owned persistent container ledger.
 *
 * Records only containers the Agent actually opened or operated through B07
 * window transactions. Never scans or fabricates contents. Entries loaded from
 * disk from a prior process run are always reported `stale: true` until
 * re-observed in the current session.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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
    enchants,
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

  function persist(): void {
    if (filePath === undefined) return;
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      const payload: PersistedLedgerFile = {
        version: 1,
        entries: [...entries.values()].map((entry) => entry.fact),
      };
      const tmpPath = `${filePath}.tmp`;
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      renameSync(tmpPath, filePath);
    } catch {
      // Persistence failure never blocks live container interaction.
    }
  }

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
      persist();
    },

    readAll(nowMs: number): readonly MinecraftContainerFact[] {
      return Object.freeze(
        [...entries.values()].map(({ fact, persistedFromPriorRun }) =>
          Object.freeze({
            ...fact,
            stale: persistedFromPriorRun || nowMs - fact.observedAt > staleAfterMs,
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
      if (removed) persist();
      return removed;
    },
  });
}
