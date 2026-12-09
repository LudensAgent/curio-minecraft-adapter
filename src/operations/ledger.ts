/**
 * B06 operation ledger.
 *
 * L4 supplies the stable `operationId`. The ledger binds it to exactly one
 * implementation, normalized input fingerprint, trusted world context and
 * dispatch boundary. Before any call that may change the game it persists
 * `dispatching`; a repeated request for the same id therefore returns the
 * recorded result or an explicit unknown and never enters a primitive again.
 */

import type {
  AdapterEffectDeclaration,
  AdapterEffectReserveReply,
  AdapterEffectReserveRequest,
  AdapterEffectSettleRequest,
  AdapterOperationEvidence,
  AdapterOperationLookup,
  AdapterOperationProgress,
  AdapterOperationProgressReplay,
  AdapterOperationProgressReplayRequest,
  AdapterOperationResult,
  AdapterOperationStatus,
  BaseImplementationIdentity,
  ExecutionBindingRef,
} from "@ludensagent/execution/contracts";

import type { MinecraftActionResult } from "../actions/types.ts";
import {
  normalizeOperationEffects,
  normalizeOperationInputs,
  operationEffectsFingerprint,
  sameImplementationIdentity,
  type MinecraftOperationJson,
  type NormalizedOperationInputs,
} from "./identity.ts";
import {
  MAX_ACCEPTED_PROGRESS_EVENTS,
  MAX_ACCEPTED_PROGRESS_STAGE_BYTES,
  MAX_ACCEPTED_PROGRESS_SUMMARY_BYTES,
  OPERATION_LEDGER_FORMAT,
  OPERATION_LEDGER_SCHEMA_VERSION,
  type MinecraftOperationConsumption,
  type MinecraftOperationEvidenceRef,
  type MinecraftOperationPhase,
  type MinecraftOperationProgressEvent,
  type MinecraftOperationProgressHistory,
  type MinecraftOperationRecord,
  type MinecraftOperationStore,
  type MinecraftOperationWorld,
} from "./types.ts";

export const BLOCK_EDIT_EFFECT_KEY = "block:edit";

const MAX_DIAGNOSTICS = 16;
const MAX_SUMMARY_CHARS = 1_024;
const MAX_KNOWN_OPERATIONS = 1_024;
const DEFAULT_PROGRESS_REPLAY_LIMIT = 32;
const MAX_PROGRESS_REPLAY_LIMIT = 64;
// A cursor embeds the operation id. Raw bytes alone do not bound it (JSON
// escaping can expand them), so operationIdTooLong also checks the encoded
// worst-case cursor against this limit.
const MAX_PROGRESS_REPLAY_CURSOR_BYTES = 512;
const MAX_OPERATION_ID_BYTES = 256;
const PROGRESS_REPLAY_CURSOR_VERSION = 1;

interface ProgressReplayCursor {
  readonly operationId: string;
  readonly afterSequence: number;
}

/** Opaque, operation-bound continuation cursor for progress replay. */
function encodeProgressReplayCursor(
  operationId: string,
  afterSequence: number
): string {
  return Buffer.from(
    JSON.stringify({
      v: PROGRESS_REPLAY_CURSOR_VERSION,
      operationId,
      afterSequence,
    }),
    "utf8"
  ).toString("base64url");
}

function decodeProgressReplayCursor(
  cursor: string
): ProgressReplayCursor | { readonly error: string } {
  // Bound the input before decoding: an oversized cursor must not allocate a
  // large buffer just to be rejected.
  if (
    Buffer.byteLength(cursor, "utf8") > MAX_PROGRESS_REPLAY_CURSOR_BYTES
  ) {
    return { error: "the cursor is too long" };
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return { error: "the cursor is malformed" };
  }
  if (typeof value !== "object" || value === null) {
    return { error: "the cursor is malformed" };
  }
  const record = value as Record<string, unknown>;
  if (record.v !== PROGRESS_REPLAY_CURSOR_VERSION) {
    return { error: "the cursor uses an unsupported version" };
  }
  if (
    typeof record.operationId !== "string" ||
    record.operationId.length === 0 ||
    operationIdTooLong(record.operationId) ||
    !Number.isInteger(record.afterSequence) ||
    (record.afterSequence as number) < 0
  ) {
    return { error: "the cursor is malformed" };
  }
  return {
    operationId: record.operationId,
    afterSequence: record.afterSequence as number,
  };
}

/** Contract-shaped projection shared by subscription and replay. */
export function toAdapterProgress(
  operationId: string,
  event: MinecraftOperationProgressEvent
): AdapterOperationProgress {
  return {
    operationId,
    sequence: event.sequence,
    eventId: event.eventId,
    occurredAt: event.occurredAt,
    environmentRevision: event.environmentRevision,
    ...(event.stage === undefined ? {} : { stage: event.stage }),
    ...(event.fraction === undefined ? {} : { fraction: event.fraction }),
    ...(event.important === true ? { important: true } : {}),
    summary: event.summary,
  };
}

export interface MinecraftOperationLedgerOptions {
  readonly store: MinecraftOperationStore;
  /** Stable persistent namespace for this binding. */
  readonly namespace: string;
  /**
   * Namespaces written by B06 before binding identifiers were structurally
   * encoded. Records are read only when their stored binding matches exactly;
   * a collided legacy namespace can therefore never disclose another binding's
   * operation.
   */
  readonly legacyNamespaces?: readonly string[];
  readonly binding: ExecutionBindingRef;
  /**
   * Trusted composition context. `null` means the composition did not supply
   * a verifiable cross-process world identity and generation; persistent L4
   * dispatch then fails closed while local B05 actions keep working. A reader
   * that throws is treated as unavailable: dispatch/lookup calls propagate a
   * failure, while a progress report converts it into the same unverifiable
   * rejection and records a diagnostic.
   */
  readonly readWorld: () => MinecraftOperationWorld | null;
  readonly now: () => number;
  /**
   * Effect keys the Adapter can strictly reserve and settle. Each is a
   * binding-scoped dispatch budget, not an inventory lock.
   */
  readonly effectLimits?: readonly AdapterEffectDeclaration[];
  /**
   * Per-operation progress history cap. Defaults to 32 and is clamped to the
   * store's accepted maximum.
   */
  readonly progressHistoryLimit?: number;
  /**
   * Per-event summary cap in UTF-8 bytes. Defaults to 512 and is clamped to
   * the store's accepted maximum.
   */
  readonly maxProgressSummaryBytes?: number;
}

export interface MinecraftOperationReportProgressInput {
  readonly stage?: string;
  readonly fraction?: number;
  /**
   * Marks the event as an important milestone. L4 delivers it on the control
   * lane so the Agent can plan while the delegation finishes. The flag never
   * changes the delegation and never proves a terminal outcome. The notice
   * carries only `summary`, so the summary must stand alone; `stage` and
   * `fraction` stay in the operation record.
   */
  readonly important?: boolean;
  readonly summary: string;
}

export interface MinecraftOperationInvokeInput {
  readonly operationId: string;
  readonly implementation: BaseImplementationIdentity;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly reservedEffects: readonly AdapterEffectDeclaration[];
  readonly signal?: AbortSignal;
}

/** The immutable inputs a real implementation executes. */
export interface MinecraftOperationRunSnapshot {
  readonly inputs: Readonly<Record<string, MinecraftOperationJson>>;
  readonly reservedEffects: readonly AdapterEffectDeclaration[];
  /**
   * Report one genuinely completed sub-step for the current operation. The
   * ledger assigns sequence/eventId and persists before notifying.
   */
  readonly reportProgress: (
    input: MinecraftOperationReportProgressInput,
  ) => Promise<MinecraftOperationProgressEvent>;
}

/**
 * What one implementation delivered: its B05 receipt, and optionally a stable
 * domain output declared by the Base Skill output contract. The receipt stays
 * the evidence; the output is the value L4 exposes to callers.
 */
export type MinecraftOperationRunResult =
  | MinecraftActionResult
  | {
      readonly receipt: MinecraftActionResult;
      readonly output?: unknown;
    };

function isRunOutcome(
  value: MinecraftOperationRunResult
): value is { readonly receipt: MinecraftActionResult; readonly output?: unknown } {
  return typeof value === "object" && value !== null && "receipt" in value;
}

export interface MinecraftOperationLedger {
  reserve(request: AdapterEffectReserveRequest): Promise<AdapterEffectReserveReply>;
  invoke(
    input: MinecraftOperationInvokeInput,
    run: (snapshot: MinecraftOperationRunSnapshot) => Promise<MinecraftOperationRunResult>
  ): Promise<AdapterOperationResult>;
  lookup(operationId: string, signal?: AbortSignal): Promise<AdapterOperationLookup>;
  settle(request: AdapterEffectSettleRequest): Promise<void>;
  /** Operation-scoped ordinary progress. Unsubscribe is idempotent. */
  subscribeProgress(
    operationId: string,
    listener: (event: MinecraftOperationProgressEvent) => void
  ): () => void;
  /**
   * Bounded, read-only replay of persisted progress. It never dispatches,
   * changes the record, or synthesizes events; retention gaps are reported.
   */
  readProgress(
    request: AdapterOperationProgressReplayRequest,
    signal?: AbortSignal
  ): Promise<AdapterOperationProgressReplay>;
}

/**
 * An id must be bounded in two ways: a raw sanity bound, and the serialized
 * form of its worst-case replay cursor. JSON escaping (quotes, backslashes,
 * control characters, lone surrogates) can expand a 256-byte id far beyond
 * 512 cursor bytes, so checking raw bytes alone could emit a nextCursor that
 * the decoder then rejects.
 */
function operationIdTooLong(operationId: string): boolean {
  return (
    Buffer.byteLength(operationId, "utf8") > MAX_OPERATION_ID_BYTES ||
    Buffer.byteLength(
      encodeProgressReplayCursor(operationId, Number.MAX_SAFE_INTEGER),
      "utf8"
    ) > MAX_PROGRESS_REPLAY_CURSOR_BYTES
  );
}

function truncate(text: string, max = MAX_SUMMARY_CHARS): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Byte-bounded truncation that never splits a surrogate pair. */
function truncateBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let kept = "";
  let used = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (used + size + 3 > maxBytes) break;
    kept += character;
    used += size;
  }
  return `${kept}…`;
}

/**
 * A configured bound outside `[min, max]` falls back instead of producing a
 * record the reader would reject or a truncation that cannot fit its marker.
 */
function boundedCount(
  value: number | undefined,
  fallback: number,
  max: number,
  min = 1
): number {
  return value !== undefined && Number.isInteger(value) && value >= min
    ? Math.min(value, max)
    : fallback;
}

function isTerminalPhase(phase: MinecraftOperationPhase): boolean {
  return (
    phase === "completed" ||
    phase === "rejected" ||
    phase === "failed" ||
    phase === "cancelled" ||
    phase === "unknown"
  );
}

function sameWorld(
  left: MinecraftOperationWorld,
  right: MinecraftOperationWorld
): boolean {
  return (
    left.worldIdentity === right.worldIdentity &&
    left.worldGeneration === right.worldGeneration &&
    left.characterId === right.characterId
  );
}

function sameBinding(
  left: ExecutionBindingRef,
  right: ExecutionBindingRef
): boolean {
  return left.portId === right.portId && left.scopeId === right.scopeId;
}

/**
 * The full environment snapshot a progress event may be attributed to. A
 * progress report is accepted only while the process still observes exactly
 * the world the operation was admitted into; a world identity, generation,
 * character, dimension, epoch, revision or owner change closes the stream.
 */
function sameProgressEnvironment(
  admitted: MinecraftOperationWorld,
  current: MinecraftOperationWorld
): boolean {
  return (
    sameWorld(admitted, current) &&
    admitted.dimension === current.dimension &&
    admitted.sourceEpoch === current.sourceEpoch &&
    admitted.environmentRevision === current.environmentRevision &&
    admitted.ownerId === current.ownerId
  );
}

function deepFreezeJson<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const entry of value) deepFreezeJson(entry);
    return Object.freeze(value) as T;
  }
  if (typeof value === "object" && value !== null) {
    for (const entry of Object.values(value)) deepFreezeJson(entry);
    return Object.freeze(value) as T;
  }
  return value;
}

class MinecraftOperationBindingError extends Error {
  constructor() {
    super("the stored operation belongs to a different binding");
    this.name = "MinecraftOperationBindingError";
  }
}

function sameEffects(
  left: readonly AdapterEffectDeclaration[],
  right: readonly AdapterEffectDeclaration[]
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (entry, index) =>
        entry.effectKey === right[index]?.effectKey &&
        entry.amount === right[index]?.amount
    )
  );
}

function addEffects(
  target: Map<string, number>,
  effects: readonly AdapterEffectDeclaration[]
): void {
  for (const effect of effects) {
    target.set(effect.effectKey, (target.get(effect.effectKey) ?? 0) + effect.amount);
  }
}

function listEffects(amounts: Map<string, number>): AdapterEffectDeclaration[] {
  return [...amounts.entries()]
    .filter(([, amount]) => amount !== 0)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([effectKey, amount]) => ({ effectKey, amount }));
}

function mapReceiptStatus(receipt: MinecraftActionResult): AdapterOperationStatus {
  switch (receipt.status) {
    case "completed":
      return "completed";
    case "rejected":
      return "rejected";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "partial":
      // A known partial target effect is a definite failure with its
      // consumption; an unknown boundary stays unknown.
      return receipt.effectsKnown ? "failed" : "unknown";
    case "unknown":
      return "unknown";
  }
}

function requestedItemOf(receipt: MinecraftActionResult): string | null {
  // The receipt binds the exact item the primitive actually used. L4 inputs
  // are implementation-shaped and need not repeat it.
  const item = receipt.inputs.item;
  return typeof item === "string" && item.length > 0 ? item : null;
}

function isBlockTarget(receipt: MinecraftActionResult): boolean {
  // Mine and place operate on an exact cell and carry `{ position }` without
  // a `kind` discriminator; interact and use_item carry an explicit kind.
  if (
    receipt.actionType === "mine_cell" ||
    receipt.actionType === "place_cell"
  ) {
    return true;
  }
  const target = receipt.target;
  return (
    typeof target === "object" &&
    target !== null &&
    (target as { kind?: unknown }).kind === "block"
  );
}

/**
 * Effects the receipt itself proves. Unrelated inventory changes are never
 * converted into consumption for this operation.
 */
function consumedEffectsOf(
  receipt: MinecraftActionResult
): readonly AdapterEffectDeclaration[] {
  const amounts = new Map<string, number>();
  const accounting = receipt.effectAccounting;
  if (accounting !== undefined) {
    // B07 transactions distinguish a transfer or workstation move from an
    // item that actually left the player's control. Only `consumed` maps to
    // the existing `item:<name>` count key.
    for (const change of accounting.consumed) {
      if (change.delta !== null && change.delta < 0) {
        amounts.set(
          `item:${change.item}`,
          (amounts.get(`item:${change.item}`) ?? 0) - change.delta
        );
      }
    }
    return Object.freeze(listEffects(amounts));
  }
  const item = requestedItemOf(receipt);
  if (item !== null) {
    const change = receipt.resourceChanges.find((entry) => entry.item === item);
    if (change !== undefined && change.delta !== null && change.delta < 0) {
      amounts.set(`item:${item}`, -change.delta);
    }
  }
  const blockAction =
    receipt.actionType === "mine_cell" ||
    receipt.actionType === "place_cell" ||
    receipt.actionType === "interact" ||
    receipt.actionType === "use_item";
  if (
    blockAction &&
    isBlockTarget(receipt) &&
    receipt.observedOutcome === "confirmed" &&
    receipt.attribution === "exact_target_effect"
  ) {
    amounts.set(BLOCK_EDIT_EFFECT_KEY, 1);
  }
  return Object.freeze(listEffects(amounts));
}

function evidenceOf(receipt: MinecraftActionResult): readonly MinecraftOperationEvidenceRef[] {
  const refs: string[] = [];
  const add = (ref: string): void => {
    if (!refs.includes(ref)) refs.push(ref);
  };
  for (const ref of receipt.evidenceRefs) add(ref);
  if (receipt.beforeCaptureId !== null) add(`capture:${receipt.beforeCaptureId}`);
  if (receipt.afterCaptureId !== null) add(`capture:${receipt.afterCaptureId}`);
  for (const id of receipt.sourceEventIds) add(`event:${id}`);
  add(`action:${receipt.actionId}`);
  return Object.freeze(
    refs.map((ref) =>
      Object.freeze({
        ref,
        kind: ref.slice(0, Math.max(0, ref.indexOf(":"))) || "evidence",
        observedAt: receipt.returnedAt,
      })
    )
  );
}

function operationEvidence(
  evidence: readonly MinecraftOperationEvidenceRef[]
): readonly AdapterOperationEvidence[] {
  return evidence.map((entry) =>
    Object.freeze({
      ref: entry.ref,
      kind: entry.kind,
      observedAt: entry.observedAt,
    })
  );
}

export function createMinecraftOperationLedger(
  options: MinecraftOperationLedgerOptions
): MinecraftOperationLedger {
  const namespace = options.namespace;
  const binding = Object.freeze({
    portId: options.binding.portId,
    scopeId: options.binding.scopeId,
  });
  const legacyNamespaces = Object.freeze(
    [...new Set(options.legacyNamespaces ?? [])].filter(
      (candidate) => candidate !== namespace
    )
  );
  const progressHistoryLimit = boundedCount(
    options.progressHistoryLimit,
    32,
    MAX_ACCEPTED_PROGRESS_EVENTS
  );
  const maxProgressSummaryBytes = boundedCount(
    options.maxProgressSummaryBytes,
    512,
    MAX_ACCEPTED_PROGRESS_SUMMARY_BYTES,
    4
  );
  const progressListeners = new Map<
    string,
    Set<(event: MinecraftOperationProgressEvent) => void>
  >();
  /**
   * Synchronous view of operations this process has read. It lets a
   * subscription reject a known terminal or environment-stale operation
   * without an async read. A not-yet-dispatched operation is absent and its
   * subscription stays pending until admission.
   */
  const knownOperations = new Map<
    string,
    { readonly environmentRevision: string; readonly phase: MinecraftOperationPhase }
  >();

  function remember(record: MinecraftOperationRecord): void {
    // Re-insert so eviction is least-recently-read rather than first-inserted.
    knownOperations.delete(record.operationId);
    knownOperations.set(record.operationId, {
      environmentRevision: record.world.environmentRevision,
      phase: record.phase,
    });
    // The synchronous view only improves subscription rejection. Keep it
    // bounded so a long-lived process cannot accumulate every operation.
    while (knownOperations.size > MAX_KNOWN_OPERATIONS) {
      const oldest = knownOperations.keys().next().value;
      if (oldest === undefined) break;
      knownOperations.delete(oldest);
    }
  }

  function progressOf(
    record: MinecraftOperationRecord
  ): MinecraftOperationProgressHistory {
    return (
      record.progress ?? {
        lastSequence: 0,
        events: [],
        truncated: false,
      }
    );
  }

  function notifyProgress(
    operationId: string,
    event: MinecraftOperationProgressEvent
  ): void {
    const listeners = progressListeners.get(operationId);
    if (listeners === undefined) return;
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // A progress observer must never break the operation.
      }
    }
  }

  /**
   * The only reporter allowed to append progress for an operation. A retry
   * installs a fresh token, so a reporter captured by an implementation that
   * already returned (including after a throw whose persisted phase stays
   * `dispatching`) can never write into the retry.
   */
  const activeInvocations = new Map<string, symbol>();

  function closeProgress(operationId: string): void {
    activeInvocations.delete(operationId);
    progressListeners.delete(operationId);
  }

  /**
   * Record a progress rejection on the operation's bounded diagnostics. This
   * is best effort: a concurrent writer may win the CAS, and that must never
   * change the rejection itself.
   */
  async function rejectProgressWithDiagnostic(
    record: MinecraftOperationRecord,
    line: string
  ): Promise<void> {
    try {
      await options.store.update(withDiagnostic(record, line), record.version);
    } catch {
      // A diagnostic write failure cannot change the rejection.
    }
  }

  /**
   * Persist one genuine sub-step for the current operation before notifying.
   * The ledger owns sequence/eventId; callers cannot choose another
   * operation or the terminal result.
   */
  async function reportProgress(
    operationId: string,
    invocation: symbol,
    input: MinecraftOperationReportProgressInput
  ): Promise<MinecraftOperationProgressEvent> {
    if (
      typeof input.summary !== "string" ||
      input.summary.length === 0
    ) {
      throw new Error("progress summary must be a non-empty string");
    }
    if (
      input.stage !== undefined &&
      (typeof input.stage !== "string" || input.stage.length === 0)
    ) {
      throw new Error("progress stage must be a non-empty string");
    }
    if (
      input.fraction !== undefined &&
      (!Number.isFinite(input.fraction) ||
        input.fraction < 0 ||
        input.fraction > 1)
    ) {
      throw new Error("progress fraction must be within [0, 1]");
    }
    if (
      input.important !== undefined &&
      typeof input.important !== "boolean"
    ) {
      throw new Error("progress important must be a boolean");
    }
    if (activeInvocations.get(operationId) !== invocation) {
      try {
        const record = await readOwned(operationId, false);
        if (record !== null) {
          await rejectProgressWithDiagnostic(
            record,
            "late progress rejected after the invocation ended"
          );
        }
      } catch {
        // A diagnostic read failure cannot change the rejection.
      }
      throw new Error("the operation is not accepting progress");
    }
    const occurredAt = options.now();
    if (!Number.isFinite(occurredAt) || occurredAt < 0) {
      throw new Error(
        "progress occurredAt must be a finite non-negative timestamp"
      );
    }
    const record = await readOwned(operationId, false);
    if (record === null) {
      throw new Error("the operation is not in the ledger");
    }
    if (record.phase !== "dispatching") {
      // The report is rejected, but the fact that an implementation tried to
      // report after the terminal boundary stays diagnosable.
      await rejectProgressWithDiagnostic(
        record,
        `late progress rejected after the operation became ${record.phase}`
      );
      throw new Error("the operation is not accepting progress");
    }
    // Environment fence: the record's world is the admission snapshot (from
    // reserve or the first invoke), and progress may only describe work in
    // the world this process still observes. A drift between reserve and
    // invoke therefore still dispatches under B06's identity check but every
    // report here is fenced. The read is repeated immediately before the CAS so a
    // reconnect, dimension change, generation change or owner takeover between
    // dispatch and this report is caught. It cannot be atomic with the game's
    // own environment change; the strongest guarantee is that every accepted
    // event carries the revision observed at this fence, and the next report
    // re-checks it. A reader that throws is treated like an unverifiable
    // environment, never like an accepted report.
    let currentWorld: MinecraftOperationWorld | null;
    try {
      currentWorld = options.readWorld();
    } catch {
      currentWorld = null;
    }
    if (
      currentWorld === null ||
      !sameProgressEnvironment(record.world, currentWorld)
    ) {
      await rejectProgressWithDiagnostic(
        record,
        currentWorld === null
          ? "progress rejected because the current environment is unverifiable"
          : "progress rejected because the operation environment changed"
      );
      throw new Error(
        "the operation environment does not match the current environment"
      );
    }
    const current = progressOf(record);
    const sequence = current.lastSequence + 1;
    const event: MinecraftOperationProgressEvent = Object.freeze({
      eventId: `${operationId}:${sequence}`,
      sequence,
      occurredAt,
      environmentRevision: record.world.environmentRevision,
      ...(input.stage === undefined
        ? {}
        : {
            stage: truncateBytes(
              input.stage,
              MAX_ACCEPTED_PROGRESS_STAGE_BYTES
            ),
          }),
      ...(input.fraction === undefined ? {} : { fraction: input.fraction }),
      ...(input.important === true ? { important: true } : {}),
      summary: truncateBytes(input.summary, maxProgressSummaryBytes),
    });
    const events = [...current.events, event];
    const history: MinecraftOperationProgressHistory = Object.freeze({
      lastSequence: sequence,
      events: Object.freeze(
        events.length > progressHistoryLimit
          ? events.slice(-progressHistoryLimit)
          : events
      ),
      truncated: current.truncated || events.length > progressHistoryLimit,
    });
    const updated = await options.store.update(
      { ...record, progress: history },
      record.version
    );
    if (updated.kind !== "updated") {
      throw new Error("the progress write conflicted with a newer record");
    }
    notifyProgress(operationId, event);
    return event;
  }

  /**
   * Reads a record that belongs to this binding. `migrate` upgrades a B06
   * legacy record into the structurally encoded namespace; a read-only lookup
   * leaves it untouched. A record whose stored binding differs is never
   * returned, even when an ambiguous legacy namespace placed it on this path.
   */
  async function readOwned(
    operationId: string,
    migrate: boolean
  ): Promise<MinecraftOperationRecord | null> {
    const current = await options.store.read(namespace, operationId);
    if (current !== null) {
      if (!sameBinding(current.binding, binding)) {
        throw new MinecraftOperationBindingError();
      }
      remember(current);
      return current;
    }
    for (const legacy of legacyNamespaces) {
      const old = await options.store.read(legacy, operationId);
      if (old === null) continue;
      if (!sameBinding(old.binding, binding)) continue;
      remember(old);
      if (!migrate) return old;
      const migrated: MinecraftOperationRecord = {
        ...old,
        namespace,
        binding,
      };
      const created = await options.store.create(migrated);
      if (created.kind === "created") return migrated;
      if (!sameBinding(created.record.binding, binding)) {
        throw new MinecraftOperationBindingError();
      }
      remember(created.record);
      return created.record;
    }
    return null;
  }

  /**
   * All records that count for this binding's budget. Legacy records remain
   * part of the budget line after the namespace encoding change; a newer copy
   * in the current namespace wins.
   */
  async function listOwned(): Promise<readonly MinecraftOperationRecord[]> {
    const byId = new Map<string, MinecraftOperationRecord>();
    for (const candidate of [namespace, ...legacyNamespaces]) {
      const records = await options.store.list(candidate);
      for (const record of records) {
        if (!sameBinding(record.binding, binding)) continue;
        const existing = byId.get(record.operationId);
        if (existing === undefined || record.version > existing.version) {
          byId.set(record.operationId, record);
        }
      }
    }
    return [...byId.values()];
  }

  const limits = (() => {
    const declared = options.effectLimits ?? [];
    if (declared.length === 0) return null;
    const map = new Map<string, number>();
    for (const effect of declared) {
      if (
        Number.isFinite(effect.amount) &&
        effect.amount > 0 &&
        typeof effect.effectKey === "string" &&
        effect.effectKey.length > 0
      ) {
        map.set(effect.effectKey, effect.amount);
      }
    }
    return map.size === 0 ? null : map;
  })();

  function newRecord(input: {
    readonly operationId: string;
    readonly implementation: BaseImplementationIdentity;
    readonly inputs: NormalizedOperationInputs["value"] | null;
    readonly inputsFingerprint: string | null;
    readonly effects: readonly AdapterEffectDeclaration[];
    readonly world: MinecraftOperationWorld;
  }): MinecraftOperationRecord {
    const now = options.now();
    return {
      format: OPERATION_LEDGER_FORMAT,
      schemaVersion: OPERATION_LEDGER_SCHEMA_VERSION,
      namespace,
      binding,
      operationId: input.operationId,
      implementation: Object.freeze({ ...input.implementation }),
      inputs: input.inputs,
      inputsFingerprint: input.inputsFingerprint,
      effectFingerprint: operationEffectsFingerprint(input.effects),
      reservedEffects: Object.freeze([...input.effects]),
      world: Object.freeze({ ...input.world }),
      phase: "received",
      actionId: null,
      receivedAt: now,
      dispatchingAt: null,
      finishedAt: null,
      result: null,
      consumption: Object.freeze({
        reserved: Object.freeze([...input.effects]),
        consumed: Object.freeze([]),
        unknown: false,
        settled: false,
        settlementOutcome: null,
        conflict: false,
      }),
      evidence: Object.freeze([]),
      diagnostics: Object.freeze([]),
      version: 0,
    };
  }

  function unknownResult(
    operationId: string,
    code: string,
    message: string,
    status: "unknown" | "rejected" = "unknown"
  ): AdapterOperationResult {
    return Object.freeze({
      operationId,
      status,
      summary: truncate(message),
      observedAt: options.now(),
      evidence: Object.freeze([]),
      consumedEffects: Object.freeze([]),
      effectsKnown: status === "rejected",
      error: Object.freeze({ code, message: truncate(message) }),
    });
  }

  function conflictResult(
    operationId: string,
    message: string
  ): AdapterOperationResult {
    return unknownResult(operationId, "operation_conflict", message, "rejected");
  }

  function withDiagnostic(
    record: MinecraftOperationRecord,
    line: string
  ): MinecraftOperationRecord {
    const diagnostics = [...record.diagnostics, truncate(line)].slice(-MAX_DIAGNOSTICS);
    return { ...record, diagnostics: Object.freeze(diagnostics) };
  }

  function recordForBudget(
    counts: Map<string, number>,
    record: MinecraftOperationRecord
  ): void {
    if (record.consumption.settled) {
      addEffects(counts, record.consumption.consumed);
      if (record.consumption.unknown) addEffects(counts, record.consumption.reserved);
      return;
    }
    addEffects(counts, record.consumption.reserved);
  }

  /**
   * The binding-scoped effect line. Unsupported keys do not participate (L4
   * records them as estimated); supported keys are enforced even when the
   * caller skipped `reserveEffect`, because invoke must not exceed a limit the
   * adapter claims it controls.
   */
  function budgetReason(
    records: readonly MinecraftOperationRecord[],
    world: MinecraftOperationWorld,
    excludeOperationId: string,
    effects: readonly AdapterEffectDeclaration[]
  ): string | null {
    if (limits === null) return null;
    const counts = new Map<string, number>();
    for (const record of records) {
      if (record.operationId === excludeOperationId) continue;
      if (!sameWorld(record.world, world)) continue;
      recordForBudget(counts, record);
    }
    for (const effect of effects) {
      const limit = limits.get(effect.effectKey);
      if (limit === undefined) continue;
      if ((counts.get(effect.effectKey) ?? 0) + effect.amount > limit) {
        return `effect budget for ${effect.effectKey} is exhausted`;
      }
    }
    return null;
  }

  async function reserve(
    request: AdapterEffectReserveRequest
  ): Promise<AdapterEffectReserveReply> {
    request.signal?.throwIfAborted();
    if (
      typeof request.operationId !== "string" ||
      request.operationId.length === 0
    ) {
      return {
        kind: "rejected",
        reason: "the operation id must be a non-empty string",
      };
    }
    if (operationIdTooLong(request.operationId)) {
      return { kind: "rejected", reason: "the operation id is too long" };
    }
    const world = options.readWorld();
    if (world === null) {
      return {
        kind: "unsupported",
        reason:
          "the composition did not provide a verifiable world identity and generation",
      };
    }
    let effects: readonly AdapterEffectDeclaration[];
    try {
      effects = normalizeOperationEffects(request.effects);
    } catch (error) {
      return {
        kind: "rejected",
        reason: truncate(error instanceof Error ? error.message : "invalid effects"),
      };
    }
    if (effects.length === 0) return { kind: "reserved" };
    if (limits === null) {
      return {
        kind: "unsupported",
        reason: "no adapter-controlled effect limits are configured",
      };
    }
    const unsupported = effects.filter((effect) => !limits.has(effect.effectKey));
    if (unsupported.length > 0) {
      return {
        kind: "unsupported",
        reason: `no controlled reservation exists for ${unsupported
          .map((effect) => effect.effectKey)
          .join(", ")}`,
      };
    }
    const fingerprint = operationEffectsFingerprint(effects);

    try {
      return await options.store.withNamespaceLock(namespace, async (guard) => {
        const existing = await readOwned(request.operationId, true);
        if (existing !== null) {
          return existingReserveReply(existing, request, effects, fingerprint, world);
        }
        const records = await listOwned();
        const reason = budgetReason(records, world, request.operationId, effects);
        if (reason !== null) {
          return { kind: "rejected", reason } as const;
        }
        const record = newRecord({
          operationId: request.operationId,
          implementation: request.implementation,
          inputs: null,
          inputsFingerprint: null,
          effects,
          world,
        });
        const created = await options.store.create(record);
        if (created.kind === "existing") {
          return existingReserveReply(created.record, request, effects, fingerprint, world);
        }
        if (!(await guard.held())) {
          // The reservation was written after this caller lost the namespace
          // lock. Undo our own version instead of consuming budget a newer
          // holder may already have counted.
          await options.store.remove(namespace, request.operationId, record.version);
          return {
            kind: "rejected",
            reason: "the ledger namespace lock was reclaimed during reservation",
          } as const;
        }
        return { kind: "reserved" } as const;
      });
    } catch (error) {
      if (error instanceof MinecraftOperationBindingError) {
        return { kind: "rejected", reason: error.message };
      }
      return {
        kind: "rejected",
        reason: truncate(
          `the operation ledger is unavailable: ${
            error instanceof Error ? error.message : String(error)
          }`
        ),
      };
    }
  }

  function existingReserveReply(
    record: MinecraftOperationRecord,
    request: AdapterEffectReserveRequest,
    effects: readonly AdapterEffectDeclaration[],
    fingerprint: string,
    world: MinecraftOperationWorld
  ): AdapterEffectReserveReply {
    if (!sameImplementationIdentity(record.implementation, request.implementation)) {
      return {
        kind: "rejected",
        reason: "the operation id is already bound to a different implementation",
      };
    }
    if (record.effectFingerprint !== fingerprint) {
      return {
        kind: "rejected",
        reason: "the operation id is already bound to different declared effects",
      };
    }
    if (!sameWorld(record.world, world)) {
      return {
        kind: "rejected",
        reason: "the operation belongs to a different world generation or character",
      };
    }
    // Same id and same declaration: idempotent, no additional occupancy.
    return { kind: "reserved" };
  }

  async function invoke(
    input: MinecraftOperationInvokeInput,
    run: (snapshot: MinecraftOperationRunSnapshot) => Promise<MinecraftActionResult>
  ): Promise<AdapterOperationResult> {
    if (input.signal?.aborted) {
      return unknownResult(
        input.operationId,
        "aborted_before_dispatch",
        "the request was aborted before the adapter could dispatch it"
      );
    }
    if (
      typeof input.operationId !== "string" ||
      input.operationId.length === 0
    ) {
      return unknownResult(
        input.operationId,
        "invalid_operation_id",
        "the operation id must be a non-empty string",
        "rejected"
      );
    }
    if (operationIdTooLong(input.operationId)) {
      return unknownResult(
        input.operationId,
        "invalid_operation_id",
        "the operation id is too long",
        "rejected"
      );
    }
    const world = options.readWorld();
    if (world === null) {
      return unknownResult(
        input.operationId,
        "identity_unverified",
        "persistent dispatch requires a composition-provided world identity and generation",
        "rejected"
      );
    }
    let normalized: NormalizedOperationInputs;
    let effects: readonly AdapterEffectDeclaration[];
    try {
      normalized = normalizeOperationInputs(input.inputs);
      effects = normalizeOperationEffects(input.reservedEffects);
    } catch (error) {
      return unknownResult(
        input.operationId,
        "invalid_input",
        error instanceof Error ? error.message : "invalid operation inputs",
        "rejected"
      );
    }
    const fingerprint = operationEffectsFingerprint(effects);

    try {
      const initial = await readOwned(input.operationId, true);
      if (initial === null) {
        const created = await options.store.create(
          newRecord({
            operationId: input.operationId,
            implementation: input.implementation,
            inputs: normalized.value,
            inputsFingerprint: normalized.fingerprint,
            effects,
            world,
          })
        );
        if (created.kind === "existing") {
          const mismatch = identityMismatch(created.record, input, normalized, fingerprint);
          if (mismatch !== null) return conflictResult(input.operationId, mismatch);
        }
      }

      type Claim =
        | { readonly kind: "claimed"; readonly record: MinecraftOperationRecord }
        | { readonly kind: "result"; readonly result: AdapterOperationResult }
        | { readonly kind: "conflict"; readonly message: string }
        | { readonly kind: "inflight" }
        | { readonly kind: "world_changed" }
        | { readonly kind: "budget"; readonly reason: string }
        | { readonly kind: "lost_ownership" }
        | { readonly kind: "unavailable" };

      const claim = await options.store.withNamespaceLock(
        namespace,
        async (guard): Promise<Claim> => {
          const current = await readOwned(input.operationId, true);
          if (current === null) return { kind: "unavailable" };
          const mismatch = identityMismatch(current, input, normalized, fingerprint);
          if (mismatch !== null) return { kind: "conflict", message: mismatch };
          if (!sameWorld(current.world, world)) return { kind: "world_changed" };
          if (current.result !== null) return { kind: "result", result: current.result };
          if (current.phase !== "received") return { kind: "inflight" };
          if (
            limits !== null &&
            effects.some((effect) => limits.has(effect.effectKey))
          ) {
            const records = await listOwned();
            const reason = budgetReason(records, world, input.operationId, effects);
            if (reason !== null) {
              // The operation never dispatched. Release its reservation so a
              // caller that does not settle the rejected result cannot leak
              // budget capacity; the record remains retryable.
              const released: MinecraftOperationRecord = {
                ...current,
                consumption: Object.freeze({
                  ...current.consumption,
                  consumed: Object.freeze([]),
                  unknown: false,
                  settled: true,
                  settlementOutcome: "rejected",
                }),
              };
              const releasedUpdate = await options.store.update(
                released,
                current.version
              );
              if (releasedUpdate.kind !== "updated") {
                // The reservation stays occupied rather than risking a
                // release that was never persisted.
                return {
                  kind: "budget",
                  reason: `${reason}; the reservation release could not be persisted`,
                };
              }
              return { kind: "budget", reason };
            }
          }
          const next: MinecraftOperationRecord = {
            ...current,
            inputs: normalized.value,
            inputsFingerprint: normalized.fingerprint,
            effectFingerprint: fingerprint,
            reservedEffects: Object.freeze([...effects]),
            phase: "dispatching",
            dispatchingAt: options.now(),
            // A retry starts a fresh dispatch window. Do not carry a prior
            // budget release or settlement into the in-flight record: it
            // would make the reservation invisible to the budget line.
            consumption: Object.freeze({
              reserved: Object.freeze([...effects]),
              consumed: Object.freeze([]),
              unknown: false,
              settled: false,
              settlementOutcome: null,
              conflict: false,
            }),
          };
          const updated = await options.store.update(next, current.version);
          if (updated.kind !== "updated") return { kind: "inflight" };
          if (!(await guard.held())) {
            // Our lock was stolen while the transition was being committed.
            // The dispatch right must not survive that: undo our own version
            // (a newer version, if any, is untouched) and stay unknown.
            await options.store.remove(
              namespace,
              input.operationId,
              updated.record.version
            );
            return { kind: "lost_ownership" };
          }
          return { kind: "claimed", record: updated.record };
        }
      );

      switch (claim.kind) {
        case "result":
          closeProgress(input.operationId);
          return claim.result;
        case "conflict":
          // Another invocation may own the live operation; keep its stream.
          return conflictResult(input.operationId, claim.message);
        case "world_changed":
          return unknownResult(
            input.operationId,
            "world_changed",
            "the operation belongs to a different world generation or character; its evidence is isolated"
          );
        case "inflight":
          // Another invocation owns the live operation; its stream stays open.
          return unknownResult(
            input.operationId,
            "dispatch_result_unknown",
            "the operation may already be dispatched and has no persisted result"
          );
        case "lost_ownership":
          return unknownResult(
            input.operationId,
            "dispatch_ownership_lost",
            "the ledger lock was reclaimed before this caller could dispatch"
          );
        case "budget":
          closeProgress(input.operationId);
          return unknownResult(
            input.operationId,
            "effect_budget_exhausted",
            claim.reason,
            "rejected"
          );
        case "unavailable":
          closeProgress(input.operationId);
          return unknownResult(
            input.operationId,
            "ledger_unavailable",
            "the operation record is unavailable"
          );
        case "claimed":
          return await dispatch(claim.record, input, effects, run);
      }
    } catch (error) {
      closeProgress(input.operationId);
      if (error instanceof MinecraftOperationBindingError) {
        return conflictResult(input.operationId, error.message);
      }
      return unknownResult(
        input.operationId,
        "ledger_unavailable",
        `the operation ledger is unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  function identityMismatch(
    record: MinecraftOperationRecord,
    input: MinecraftOperationInvokeInput,
    normalized: NormalizedOperationInputs,
    fingerprint: string
  ): string | null {
    if (!sameImplementationIdentity(record.implementation, input.implementation)) {
      return "the operation id is already bound to a different implementation";
    }
    if (
      record.inputsFingerprint !== null &&
      record.inputsFingerprint !== normalized.fingerprint
    ) {
      return "the operation id is already bound to different inputs";
    }
    if (record.effectFingerprint !== fingerprint) {
      return "the operation id is already bound to different declared effects";
    }
    return null;
  }

  async function dispatch(
    record: MinecraftOperationRecord,
    input: MinecraftOperationInvokeInput,
    effects: readonly AdapterEffectDeclaration[],
    run: (snapshot: MinecraftOperationRunSnapshot) => Promise<MinecraftOperationRunResult>
  ): Promise<AdapterOperationResult> {
    // The persisted, normalized record is the only input the real
    // implementation may execute. Freeze it so a late mutation of the caller's
    // original objects cannot change what was fingerprinted and reserved.
    const invocation = Symbol(input.operationId);
    activeInvocations.set(input.operationId, invocation);
    const snapshot: MinecraftOperationRunSnapshot = Object.freeze({
      inputs: deepFreezeJson(
        record.inputs ?? ({} as Readonly<Record<string, MinecraftOperationJson>>)
      ),
      reservedEffects: deepFreezeJson([...record.reservedEffects]),
      reportProgress: (progress: MinecraftOperationReportProgressInput) =>
        reportProgress(input.operationId, invocation, progress),
    });
    let receipt: MinecraftActionResult;
    let output: unknown;
    try {
      const completed = await run(snapshot);
      if (isRunOutcome(completed)) {
        receipt = completed.receipt;
        output = completed.output === undefined ? undefined : deepFreezeJson(completed.output);
      } else {
        receipt = completed;
      }
    } catch (error) {
      closeProgress(input.operationId);
      // The dispatch mark is already durable. The operation must stay unknown
      // and must never be replayed.
      try {
        // Progress writes may have advanced the record since dispatch began.
        const latest =
          (await options.store.read(namespace, input.operationId)) ?? record;
        await options.store.update(
          withDiagnostic(
            latest,
            `operation dispatch threw: ${
              error instanceof Error ? error.message : String(error)
            }`
          ),
          latest.version
        );
      } catch {
        // A diagnostic write failure cannot change the dispatch fact.
      }
      return unknownResult(
        input.operationId,
        "operation_unknown",
        `the operation may have changed the game: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    const status = mapReceiptStatus(receipt);
    const consumed = consumedEffectsOf(receipt);
    const evidence = evidenceOf(receipt);
    const result: AdapterOperationResult = Object.freeze({
      operationId: input.operationId,
      status,
      summary: truncate(receipt.summary),
      observedAt: receipt.returnedAt,
      evidence: operationEvidence(evidence),
      consumedEffects: consumed,
      effectsKnown: receipt.effectsKnown,
      // The historical shape exposed the receipt. Base implementations that
      // declare a stable output expose it instead; the receipt stays in the
      // durable record through actionId/evidence/consumption.
      output: output === undefined ? receipt : output,
      ...(status === "completed"
        ? {}
        : {
            error: Object.freeze({
              code: receipt.stopReason ?? receipt.status,
              message: truncate(receipt.summary),
            }),
          }),
    });
    const noSideEffect =
      receipt.sdkOutcome === "not_invoked" &&
      receipt.effectsKnown &&
      (status === "rejected" || status === "cancelled" || status === "failed");
    const consumption: MinecraftOperationConsumption = Object.freeze({
      reserved: Object.freeze([...effects]),
      consumed,
      unknown: !receipt.effectsKnown,
      settled: noSideEffect,
      settlementOutcome: noSideEffect ? status : null,
      conflict: false,
    });
    // Progress writes advance the record version while the operation runs.
    // The terminal write rebuilds on the latest persisted record and retries
    // a lost CAS, so a concurrent progress append cannot turn a completed
    // receipt into unknown.
    let latestRecord =
      (await options.store.read(namespace, input.operationId)) ?? record;
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const next: MinecraftOperationRecord = {
          ...latestRecord,
          phase: status,
          actionId: receipt.actionId,
          finishedAt: receipt.returnedAt,
          result,
          evidence,
          consumption,
        };
        const updated = await options.store.update(next, latestRecord.version);
        if (updated.kind === "updated") {
          remember(updated.record);
          closeProgress(input.operationId);
          return result;
        }
        const latest = await options.store.read(namespace, input.operationId);
        if (latest?.result !== null && latest?.result !== undefined) {
          remember(latest);
          closeProgress(input.operationId);
          return latest.result;
        }
        if (latest === null) break;
        latestRecord = latest;
      }
      closeProgress(input.operationId);
      return unknownResult(
        input.operationId,
        "ledger_write_failed",
        "the operation receipt could not be persisted"
      );
    } catch (error) {
      closeProgress(input.operationId);
      return unknownResult(
        input.operationId,
        "ledger_write_failed",
        `the operation receipt could not be persisted: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  async function lookup(
    operationId: string,
    signal?: AbortSignal
  ): Promise<AdapterOperationLookup> {
    signal?.throwIfAborted();
    if (
      typeof operationId !== "string" ||
      operationId.length === 0 ||
      operationIdTooLong(operationId)
    ) {
      return { status: "unknown", reason: "invalid_operation_id" };
    }
    let record: MinecraftOperationRecord | null;
    try {
      // A lookup is read-only: it never migrates a record or writes a file.
      record = await readOwned(operationId, false);
    } catch (error) {
      return {
        status: "unknown",
        reason:
          error instanceof MinecraftOperationBindingError
            ? "operation_binding_mismatch"
            : `the operation ledger is unreadable: ${
                error instanceof Error ? error.message : String(error)
              }`,
      };
    }
    if (record === null) {
      return { status: "unknown", reason: "operation_not_found" };
    }
    const world = options.readWorld();
    if (world === null) {
      return { status: "unknown", reason: "world_identity_unavailable" };
    }
    if (!sameWorld(record.world, world)) {
      return { status: "unknown", reason: "world_or_character_changed" };
    }
    if (record.result !== null) {
      return { status: "known", result: record.result };
    }
    return {
      status: "unknown",
      reason:
        record.phase === "dispatching"
          ? "dispatch_result_unknown"
          : "operation_not_dispatched",
    };
  }

  async function settle(request: AdapterEffectSettleRequest): Promise<void> {
    try {
      await options.store.withNamespaceLock(namespace, async () => {
        // Settlement is authoritative only for the binding that owns the
        // record. A foreign or ambiguous record is left untouched.
        const record = await readOwned(request.operationId, true);
        if (record === null) return;
        let requestedConsumed: readonly AdapterEffectDeclaration[];
        let requestedReserved: readonly AdapterEffectDeclaration[];
        try {
          requestedConsumed = normalizeOperationEffects(request.consumed);
          requestedReserved = normalizeOperationEffects(request.reserved);
        } catch {
          const flagged = withDiagnostic(
            record,
            "settlement was rejected because its effect declarations are invalid"
          );
          await options.store.update({ ...flagged, consumption: {
            ...flagged.consumption,
            conflict: true,
          } }, record.version);
          return;
        }
        if (record.consumption.settled) {
          const same =
            record.consumption.settlementOutcome === request.outcome &&
            sameEffects(record.consumption.consumed, requestedConsumed) &&
            sameEffects(record.consumption.reserved, requestedReserved);
          if (!same) {
            const flagged = withDiagnostic(
              record,
              "a conflicting settlement was ignored; the original settlement is retained"
            );
            await options.store.update(
              {
                ...flagged,
                consumption: { ...flagged.consumption, conflict: true },
              },
              record.version
            );
          }
          return;
        }
        // The original ledger result is authoritative for evidence. A settle
        // request that disagrees is recorded as a conflict, not applied.
        // A dispatched operation with no persisted result may have changed the
        // game; its boundary stays unknown and the reservation is not released.
        const dispatchedWithoutResult =
          record.result === null && record.phase === "dispatching";
        const ledgerConsumed = dispatchedWithoutResult
          ? []
          : record.result === null
            ? requestedConsumed
            : normalizeOperationEffects(record.result.consumedEffects);
        const reservedMismatch = !sameEffects(
          record.consumption.reserved,
          requestedReserved
        );
        const consumedMismatch = !sameEffects(ledgerConsumed, requestedConsumed);
        const outcomeMismatch =
          record.result !== null && record.result.status !== request.outcome;
        const unknown =
          record.consumption.unknown ||
          record.result?.effectsKnown === false ||
          dispatchedWithoutResult;
        const diagnostics: string[] = [];
        if (reservedMismatch) {
          diagnostics.push("settlement reserved effects differ from the ledger record");
        }
        if (consumedMismatch) {
          diagnostics.push("settlement consumed effects differ from the ledger result");
        }
        if (outcomeMismatch && record.result !== null) {
          diagnostics.push(
            `settlement outcome ${request.outcome} differs from the ledger result ${record.result.status}`
          );
        }
        if (dispatchedWithoutResult) {
          diagnostics.push(
            "a settlement arrived for a dispatched operation with no persisted result; the effect boundary stays unknown"
          );
        }
        const consumption: MinecraftOperationConsumption = Object.freeze({
          reserved: record.consumption.reserved,
          consumed: Object.freeze([...ledgerConsumed]),
          unknown,
          settled: true,
          settlementOutcome: dispatchedWithoutResult
            ? "unknown"
            : (record.result?.status ?? request.outcome),
          conflict:
            record.consumption.conflict ||
            reservedMismatch ||
            consumedMismatch ||
            outcomeMismatch ||
            (dispatchedWithoutResult && request.outcome !== "unknown"),
        });
        const next: MinecraftOperationRecord = {
          ...record,
          consumption,
          diagnostics: Object.freeze(
            [...record.diagnostics, ...diagnostics].slice(-MAX_DIAGNOSTICS)
          ),
        };
        await options.store.update(next, record.version);
      });
    } catch {
      // L4 treats settlement as best-effort; the dispatch fact remains
      // authoritative and the reservation stays outstanding.
    }
  }

  /**
   * Read one bounded page of persisted progress. This is a pure read: it does
   * not dispatch, mutate the record, synthesize events, or reinterpret a
   * retention gap as continuity. A cursor is opaque and bound to the exact
   * operation, so it can never be used to page another operation's history.
   */
  async function readProgress(
    request: AdapterOperationProgressReplayRequest,
    signal?: AbortSignal
  ): Promise<AdapterOperationProgressReplay> {
    signal?.throwIfAborted();
    const operationId = request.operationId;
    if (typeof operationId !== "string" || operationId.length === 0) {
      return {
        kind: "invalid_request",
        operationId: typeof operationId === "string" ? operationId : "",
        reason: "the operation id must be a non-empty string",
      };
    }
    if (operationIdTooLong(operationId)) {
      return {
        kind: "invalid_request",
        operationId,
        reason: "the operation id is too long",
      };
    }
    if (request.cursor !== undefined && request.afterSequence !== undefined) {
      return {
        kind: "invalid_request",
        operationId,
        reason: "provide either afterSequence or cursor, not both",
      };
    }
    let afterSequence = 0;
    if (request.cursor !== undefined) {
      // A malformed runtime value reaches the same decoder, which reports
      // `invalid_cursor` rather than pretending the request is valid.
      const decoded = decodeProgressReplayCursor(String(request.cursor));
      if ("error" in decoded) {
        return { kind: "invalid_cursor", operationId, reason: decoded.error };
      }
      if (decoded.operationId !== operationId) {
        return {
          kind: "invalid_cursor",
          operationId,
          reason: "the cursor belongs to another operation",
        };
      }
      afterSequence = decoded.afterSequence;
    } else if (request.afterSequence !== undefined) {
      if (
        !Number.isInteger(request.afterSequence) ||
        request.afterSequence < 0
      ) {
        return {
          kind: "invalid_request",
          operationId,
          reason: "afterSequence must be a non-negative integer",
        };
      }
      afterSequence = request.afterSequence;
    }
    let limit = DEFAULT_PROGRESS_REPLAY_LIMIT;
    if (request.limit !== undefined) {
      if (!Number.isInteger(request.limit) || request.limit < 1) {
        return {
          kind: "invalid_request",
          operationId,
          reason: "limit must be a positive integer",
        };
      }
      limit = Math.min(request.limit, MAX_PROGRESS_REPLAY_LIMIT);
    }
    let record: MinecraftOperationRecord | null;
    try {
      record = await readOwned(operationId, false);
    } catch (error) {
      // A read failure is not proof that the operation is absent, and a
      // foreign-binding record must stay hidden. Both are `unavailable`, with
      // a reason that never discloses another binding's record.
      return {
        kind: "unavailable",
        operationId,
        reason:
          error instanceof MinecraftOperationBindingError
            ? "the operation record is not available to this binding"
            : `the operation record could not be read: ${
                error instanceof Error ? error.message : String(error)
              }`,
      };
    }
    if (record === null) {
      return {
        kind: "unknown_operation",
        operationId,
        reason: "the operation is not in the ledger",
      };
    }
    const history = progressOf(record);
    const firstRetainedSequence = history.events[0]?.sequence ?? null;
    const candidates = history.events.filter(
      (event) => event.sequence > afterSequence
    );
    const pageEvents = candidates.slice(0, limit);
    const hasMore = candidates.length > pageEvents.length;
    const retentionGap =
      firstRetainedSequence !== null &&
      afterSequence < firstRetainedSequence - 1;
    const lastReturned = pageEvents[pageEvents.length - 1];
    return {
      kind: "page",
      page: {
        operationId,
        environmentRevision: record.world.environmentRevision,
        latestSequence: history.lastSequence,
        firstRetainedSequence,
        events: pageEvents.map((event) =>
          toAdapterProgress(operationId, event)
        ),
        retentionGap,
        hasMore,
        nextCursor:
          hasMore && lastReturned !== undefined
            ? encodeProgressReplayCursor(operationId, lastReturned.sequence)
            : null,
      },
    };
  }

  /**
   * Subscriptions are operation-scoped. L4 subscribes before it dispatches,
   * so an unknown id is accepted as pending and starts receiving only when
   * that exact operation is admitted. A known operation with a terminal phase
   * or a different admission environment is rejected synchronously: the
   * stored environment is the operation's admission snapshot, and the current
   * world is the only context this process can still report progress for.
   */
  function subscribeProgress(
    operationId: string,
    listener: (event: MinecraftOperationProgressEvent) => void
  ): () => void {
    if (typeof operationId !== "string" || operationId.length === 0) {
      throw new Error("the operation id must be a non-empty string");
    }
    if (operationIdTooLong(operationId)) {
      throw new Error("the operation id is too long");
    }
    if (typeof listener !== "function") {
      throw new Error("the progress listener must be a function");
    }
    const known = knownOperations.get(operationId);
    if (known !== undefined) {
      if (isTerminalPhase(known.phase)) {
        throw new Error("the operation is already terminal");
      }
      const world = options.readWorld();
      if (
        world === null ||
        world.environmentRevision !== known.environmentRevision
      ) {
        throw new Error(
          "the operation environment does not match the current environment"
        );
      }
    }
    const listeners = progressListeners.get(operationId) ?? new Set();
    listeners.add(listener);
    progressListeners.set(operationId, listeners);
    return () => {
      const current = progressListeners.get(operationId);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) {
        progressListeners.delete(operationId);
      }
    };
  }

  return {
    reserve,
    invoke,
    lookup,
    settle,
    subscribeProgress,
    readProgress,
  };
}
