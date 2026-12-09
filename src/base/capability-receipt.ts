/**
 * Projects a B09/B10 capability or navigation result into the B05 receipt
 * shape the B06 ledger persists.
 *
 * The capability layer does not own a B05 receipt: it reports a domain status,
 * the action ids it dispatched, its before/after captures and diagnostics.
 * This adapter keeps those facts and never invents observed effects, resource
 * changes or exact-target attribution that the capability did not measure.
 */

import type {
  AdapterEffectDeclaration,
} from "@ludensagent/execution/contracts";

import type {
  MinecraftActionResult,
  MinecraftActionStatus,
} from "../actions/types.ts";

export interface CapabilityResultView {
  readonly status: string;
  readonly stopReason: string | null;
  readonly summary: string;
  readonly startedAt?: number;
  readonly returnedAt?: number;
  readonly beforeCaptureId?: string | null;
  readonly afterCaptureId?: string | null;
  readonly actions?: readonly {
    readonly actionId: string;
    readonly status: string;
    readonly stopReason?: string | null;
  }[];
  /** True when a dispatched movement could not be measured back. */
  readonly displacementUnknown?: boolean;
  readonly diagnostics?: readonly string[];
  readonly scope?: {
    readonly worldIdentity: string;
    readonly worldGeneration?: string;
    readonly dimension: string;
    readonly sourceEpoch: number;
    readonly environmentRevision: string;
    readonly ownerId?: string | null;
  } | null;
}

export interface CapabilityEnvironment {
  readonly worldIdentity: string;
  readonly worldGeneration: string;
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
  readonly ownerId: string;
}

export function capabilityActionStatus(
  status: string,
  options?: {
    readonly dispatched?: boolean;
    readonly displacementUnknown?: boolean;
    readonly stopReason?: string | null;
  }
): MinecraftActionStatus {
  if (options?.displacementUnknown === true) {
    return "unknown";
  }
  if (
    status === "completed" ||
    status === "ARRIVED" ||
    status === "EXPLORED" ||
    (status === "STOPPED" && options?.stopReason === "distance_met")
  ) {
    return "completed";
  }
  if (status === "partial" || status === "PARTIAL" || status === "STOPPED") {
    return "partial";
  }
  if (status === "cancelled" || status === "CANCELLED") {
    return "cancelled";
  }
  if (status === "unknown") {
    return "unknown";
  }
  if (status === "INSUFFICIENT_EVIDENCE") {
    return options?.dispatched === true ? "partial" : "rejected";
  }
  if (
    status === "blocked" ||
    status === "BLOCKED" ||
    status === "rejected" ||
    status === "unavailable" ||
    status === "BUSY" ||
    status === "NO_PATH" ||
    status === "UNAVAILABLE"
  ) {
    return "rejected";
  }
  return "failed";
}

export interface CapabilityReceiptInput {
  readonly operationId: string;
  readonly result: CapabilityResultView;
  readonly environment: CapabilityEnvironment;
  readonly now: number;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly reservedEffects: readonly AdapterEffectDeclaration[];
  /** Template-specific effect knowledge; defaults to false only for unknown. */
  readonly effectsKnown?: boolean;
  readonly observedOutcome?: "confirmed" | "not_observed" | "unknown";
}

export function capabilityReceipt(
  input: CapabilityReceiptInput
): MinecraftActionResult {
  const result = input.result;
  const scope = result.scope ?? null;
  const actionRefs = result.actions ?? [];
  const status = capabilityActionStatus(result.status, {
    dispatched: actionRefs.length > 0,
    displacementUnknown: result.displacementUnknown,
    stopReason: result.stopReason,
  });
  const evidenceRefs = [
    `capability:${input.operationId}`,
    ...(result.beforeCaptureId === null ||
    result.beforeCaptureId === undefined
      ? []
      : [`before:${result.beforeCaptureId}`]),
    ...(result.afterCaptureId === null || result.afterCaptureId === undefined
      ? []
      : [`after:${result.afterCaptureId}`]),
    ...actionRefs.map((action) => `action:${action.actionId}`),
  ];
  const dispatched = actionRefs.length > 0 || status !== "rejected";
  const observedOutcome =
    input.observedOutcome ??
    (status === "completed"
      ? "confirmed"
      : status === "unknown"
        ? "unknown"
        : "not_observed");
  return Object.freeze({
    actionId: input.operationId,
    actionType: "capability",
    status,
    acceptedAt: dispatched ? (result.startedAt ?? input.now) : null,
    startedAt: actionRefs.length === 0 ? null : (result.startedAt ?? input.now),
    returnedAt: result.returnedAt ?? input.now,
    sourceEpoch: scope?.sourceEpoch ?? input.environment.sourceEpoch,
    environmentRevision:
      scope?.environmentRevision ?? input.environment.environmentRevision,
    worldIdentity: scope?.worldIdentity ?? input.environment.worldIdentity,
    worldGeneration:
      scope?.worldGeneration ?? input.environment.worldGeneration,
    ownerId: scope?.ownerId ?? input.environment.ownerId,
    dimension: scope?.dimension ?? input.environment.dimension,
    target: null,
    inputs: input.inputs,
    sdkOutcome: actionRefs.length === 0 ? "not_invoked" : "returned",
    observedOutcome,
    stopReason: result.stopReason,
    // The capability layer has no per-action expected-effect contract; the
    // ledger already persists the caller's reserved effects separately.
    expectedEffects: [],
    observedEffects: [],
    effectsKnown: input.effectsKnown ?? status !== "unknown",
    attribution: "not_observed",
    beforeCaptureId: result.beforeCaptureId ?? null,
    afterCaptureId: result.afterCaptureId ?? null,
    sourceEventIds: [],
    eventSequences: [],
    evidenceRefs,
    resourceChanges: [],
    controlState: null,
    diagnostics: [...(result.diagnostics ?? [])],
    summary: result.summary,
  });
}

/** A local rejection for a missing owner seam; nothing was dispatched. */
export function unavailableReceipt(input: {
  readonly operationId: string;
  readonly environment: CapabilityEnvironment;
  readonly now: number;
  readonly reason: string;
  readonly code?: string;
}): MinecraftActionResult {
  return Object.freeze({
    actionId: input.operationId,
    actionType: "capability",
    status: "rejected",
    acceptedAt: null,
    startedAt: null,
    returnedAt: input.now,
    sourceEpoch: input.environment.sourceEpoch,
    environmentRevision: input.environment.environmentRevision,
    worldIdentity: input.environment.worldIdentity,
    worldGeneration: input.environment.worldGeneration,
    ownerId: input.environment.ownerId,
    dimension: input.environment.dimension,
    target: null,
    inputs: {},
    sdkOutcome: "not_invoked",
    observedOutcome: "not_observed",
    stopReason: input.code ?? input.reason,
    expectedEffects: [],
    observedEffects: [],
    effectsKnown: true,
    attribution: "not_observed",
    beforeCaptureId: null,
    afterCaptureId: null,
    sourceEventIds: [],
    eventSequences: [],
    evidenceRefs: [],
    resourceChanges: [],
    controlState: null,
    diagnostics: [input.reason],
    summary: input.reason,
  });
}
