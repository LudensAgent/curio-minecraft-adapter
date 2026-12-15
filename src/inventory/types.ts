/**
 * Adapter-native window and item identity for B07.
 *
 * A public L4 port never carries an SDK window, item or slot object. These
 * records describe exactly what was observed, in which slot namespace, at
 * which time, so a caller can bind a later transaction to the same stack and
 * a receipt can report what actually moved.
 */

import type { MinecraftBlockPosition } from "../perception/snapshot.ts";

export interface MinecraftWindowSlotRef {
  readonly namespace: "window" | "player";
  readonly slot: number;
}

export interface MinecraftObservedItem {
  readonly name: string;
  readonly count: number;
  readonly type: number | null;
  readonly metadata: number | null;
  /** SHA-256 of the serialized NBT bytes, or null when no NBT is present. */
  readonly nbtHash: string | null;
  readonly durabilityUsed: number | null;
  readonly maxDurability: number | null;
  readonly customName: string | null;
  /** Normalized potion effect id (e.g. `water_breathing`) when the NBT has one. */
  readonly potion?: string | null;
  /** Normalized enchantment ids, when the SDK exposes them. */
  readonly enchants: readonly string[] | null;
  /** Formatted `"<name> <lvl>"` enchantment labels when non-empty. */
  readonly enchantLabels?: readonly string[] | null;
  /** Adapter slot index the item was observed in, when it has one. */
  readonly slot: number | null;
}

/**
 * Caller-supplied item identity constraint. Omitted fields are not checked;
 * `name` is always required. `nbtHash` can be copied from a prior
 * `readWindow` observation.
 */
export interface MinecraftItemConstraint {
  readonly name: string;
  readonly count?: number;
  readonly metadata?: number | null;
  readonly nbtHash?: string | null;
  readonly durabilityUsed?: number | null;
  readonly customName?: string | null;
  /** Normalized potion effect id (e.g. `water`, `awkward`, `fire_resistance`). */
  readonly potion?: string;
  /** Required enchantment ids the result must contain. */
  readonly enchants?: readonly string[];
}

export interface MinecraftWindowSlotObservation {
  readonly namespace: "window" | "player";
  readonly slot: number;
  /** `null` is a confirmed empty slot, never an unread one. */
  readonly item: MinecraftObservedItem | null;
}

export interface MinecraftWindowSnapshot {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly windowId: number;
  readonly windowType: string;
  readonly title: string | null;
  /** `inventory` is window 0 while no container is open. */
  readonly state: "open" | "inventory" | "closed";
  readonly sourceEpoch: number;
  readonly dimension: string;
  readonly environmentRevision: string;
  readonly observedAt: number;
  /** Monotonic observation counter for this window session. */
  readonly revision: number;
  readonly inventoryStart: number;
  readonly inventoryEnd: number;
  readonly hotbarStart: number;
  readonly craftingResultSlot: number;
  /** Every slot in the window namespace; a missing entry means unknown. */
  readonly slots: readonly MinecraftWindowSlotObservation[];
  /** Canonical player-inventory slots; inaccessible slots are omitted. */
  readonly playerSlots: readonly MinecraftWindowSlotObservation[];
  /** False when the SDK exposes no cursor readback (not the same as empty). */
  readonly cursorKnown: boolean;
  readonly cursor: MinecraftObservedItem | null;
}

export interface MinecraftWindowClickObservation {
  readonly namespace: "window" | "player";
  readonly slot: number;
  readonly button: 0 | 1;
  readonly mode: 0 | 1 | 2 | 3 | 4;
  readonly at: number;
  /** The transaction was confirmed (1.20.1 transaction packet). */
  readonly confirmed: boolean;
}

export interface MinecraftWindowEvidence {
  readonly sessionId: string;
  readonly windowId: number;
  readonly windowType: string;
  /** The window/session before the transaction started. */
  readonly before: MinecraftWindowSnapshot;
  /** The window/session after the transaction (or its cleanup). */
  readonly after: MinecraftWindowSnapshot;
  readonly clicks: readonly MinecraftWindowClickObservation[];
  /** True when the server's full window state was requested after the clicks. */
  readonly serverSynced: boolean;
  /** Cursor residue that could not be returned within the authorization. */
  readonly cursorResidue: MinecraftObservedItem | null;
  /** Items still in a crafting grid or container input slot. */
  readonly residue: readonly MinecraftWindowSlotObservation[];
}

export interface MinecraftContainerTarget {
  readonly position: MinecraftBlockPosition;
  /** Exact expected block at the position; the adapter never substitutes. */
  readonly expectedBlock: string;
}

export interface MinecraftContainerFact {
  readonly worldIdentity: string;
  readonly worldGeneration: string;
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly position: MinecraftBlockPosition;
  readonly blockName: string;
  readonly observedAt: number;
  /** True when the last observation is older than the caller's freshness bound. */
  readonly stale: boolean;
  /** True when loaded from persisted disk state before re-observation in this session. */
  readonly fromPriorSession?: boolean;
  /** A confirmed empty observation is not the same as "never observed". */
  readonly confirmedEmpty: boolean;
  readonly slots: readonly MinecraftWindowSlotObservation[];
}
