/**
 * Durable B06 operation records.
 *
 * The ledger is a game-side-effect evidence record, not a second P6 Journal.
 * It stores only the identity, world context, dispatch boundary, receipt
 * evidence and effect accounting needed to avoid repeating a possibly-written
 * action and to answer an offline recovery query.
 */

import type {
  AdapterEffectDeclaration,
  AdapterOperationResult,
  AdapterOperationStatus,
  BaseImplementationIdentity,
  ExecutionBindingRef,
} from "@ludensagent/execution/contracts";

import type { MinecraftOperationJson } from "./identity.ts";

export const OPERATION_LEDGER_FORMAT = "ludens.minecraft-operation-ledger";
export const OPERATION_LEDGER_SCHEMA_VERSION = 1;

/**
 * Hard bounds shared by the writer and the file-store reader. A configured
 * bound above these values would produce a record this store then rejects on
 * reopen, so the ledger clamps to them instead.
 */
export const MAX_ACCEPTED_PROGRESS_EVENTS = 1_024;
export const MAX_ACCEPTED_PROGRESS_SUMMARY_BYTES = 4_096;
export const MAX_ACCEPTED_PROGRESS_STAGE_BYTES = 256;

export type MinecraftOperationPhase =
  | "received"
  | "dispatching"
  | "completed"
  | "rejected"
  | "failed"
  | "cancelled"
  | "unknown";

/**
 * Trusted cross-process context recorded with the operation. `worldIdentity`,
 * `worldGeneration` and `characterId` are the stable identity used to compare
 * bindings; the remaining fields are the execution-time evidence context
 * required by the B06 guidance (dimension, source epoch, environment revision,
 * owner) and are kept for diagnosis and recovery reasoning.
 */
export interface MinecraftOperationWorld {
  readonly worldIdentity: string;
  readonly worldGeneration: string;
  readonly characterId: string;
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
  readonly ownerId: string;
}

export interface MinecraftOperationEvidenceRef {
  readonly ref: string;
  readonly kind: string;
  readonly observedAt: number;
}

/**
 * One ordinary progress event for a single operation. It records a real
 * completed sub-step; it never proves the operation's terminal outcome.
 */
export interface MinecraftOperationProgressEvent {
  readonly eventId: string;
  /** Strictly increasing within one operationId, starting at 1. */
  readonly sequence: number;
  readonly occurredAt: number;
  readonly environmentRevision: string;
  readonly stage?: string;
  readonly fraction?: number;
  /**
   * True only for a bounded fact the Agent may want before the delegation
   * ends. L4 routes it as an `important_event`; at most one per operation is
   * emitted by the delegation itself.
   */
  readonly important?: boolean;
  readonly summary: string;
}

export interface MinecraftOperationProgressHistory {
  readonly lastSequence: number;
  readonly events: readonly MinecraftOperationProgressEvent[];
  readonly truncated: boolean;
}

export interface MinecraftOperationConsumption {
  /** Declared and atomically reserved before dispatch. */
  readonly reserved: readonly AdapterEffectDeclaration[];
  /** Effects confirmed by the adapter's own receipt evidence. */
  readonly consumed: readonly AdapterEffectDeclaration[];
  /** True when part of the boundary could not be measured. */
  readonly unknown: boolean;
  /** True once a final settlement (or a definite no-side-effect release) is durable. */
  readonly settled: boolean;
  readonly settlementOutcome: AdapterOperationStatus | null;
  /** True when a later settle disagreed with the recorded settlement. */
  readonly conflict: boolean;
}

export interface MinecraftOperationRecord {
  readonly format: typeof OPERATION_LEDGER_FORMAT;
  readonly schemaVersion: typeof OPERATION_LEDGER_SCHEMA_VERSION;
  readonly namespace: string;
  readonly binding: ExecutionBindingRef;
  readonly operationId: string;
  readonly implementation: BaseImplementationIdentity;
  /** Bound on the first invoke; `null` for a record created by reserve. */
  readonly inputs: Readonly<Record<string, MinecraftOperationJson>> | null;
  readonly inputsFingerprint: string | null;
  readonly effectFingerprint: string;
  readonly reservedEffects: readonly AdapterEffectDeclaration[];
  readonly world: MinecraftOperationWorld;
  readonly phase: MinecraftOperationPhase;
  /** Adapter action id bound to the operation after the receipt. */
  readonly actionId: string | null;
  readonly receivedAt: number;
  readonly dispatchingAt: number | null;
  readonly finishedAt: number | null;
  readonly result: AdapterOperationResult | null;
  readonly consumption: MinecraftOperationConsumption;
  readonly evidence: readonly MinecraftOperationEvidenceRef[];
  /**
   * Bounded ordinary progress history. Optional so records written before
   * progress support remain readable without a schema bump.
   */
  readonly progress?: MinecraftOperationProgressHistory;
  readonly diagnostics: readonly string[];
  /** Store-managed conditional-update version. */
  readonly version: number;
}

/**
 * Proof of namespace-lock ownership. A caller that lost the lock must undo
 * its own reservation or transition instead of committing it.
 */
export interface MinecraftOperationLockGuard {
  held(): Promise<boolean>;
}

export interface MinecraftOperationStore {
  create(
    record: MinecraftOperationRecord
  ): Promise<
    | { readonly kind: "created" }
    | { readonly kind: "existing"; readonly record: MinecraftOperationRecord }
  >;
  read(namespace: string, operationId: string): Promise<MinecraftOperationRecord | null>;
  update(
    record: MinecraftOperationRecord,
    expectedVersion: number
  ): Promise<
    | { readonly kind: "updated"; readonly record: MinecraftOperationRecord }
    | { readonly kind: "conflict" }
    | { readonly kind: "missing" }
  >;
  /**
   * Removes one committed version. Used only to undo a transition the caller
   * just made after discovering that its namespace lock was reclaimed.
   */
  remove(namespace: string, operationId: string, version: number): Promise<void>;
  list(namespace: string): Promise<readonly MinecraftOperationRecord[]>;
  /** Serializes the read-check-write budget transitions of one namespace. */
  withNamespaceLock<T>(
    namespace: string,
    task: (guard: MinecraftOperationLockGuard) => Promise<T>
  ): Promise<T>;
}

export class MinecraftOperationStoreError extends Error {
  readonly path: string;

  constructor(message: string, path: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MinecraftOperationStoreError";
    this.path = path;
  }
}
