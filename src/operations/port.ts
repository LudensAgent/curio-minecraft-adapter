/**
 * The real L4 port for persistent operations.
 *
 * A trusted composition injects one or more B06 base implementations. The
 * port returns only exact five-field identity matches; everything else stays
 * `null`. Each returned implementation is wrapped so every invoke passes
 * through the durable ledger before any B05 primitive can run.
 */

import type {
  AdapterEffectDeclaration,
  AdapterEffectReserveRequest,
  AdapterEffectSettleRequest,
  AdapterEnvironmentSnapshot,
  AdapterInputValidationRequest,
  AdapterInputValidationResult,
  AdapterOperationProgress,
  AdapterOperationProgressReplay,
  AdapterOperationProgressReplayRequest,
  AdapterOperationRequest,
  AdapterOperationResult,
  BaseImplementationIdentity,
  BaseSkillImplementation,
  ExecutionBindingRef,
  SkillAdapterPort,
} from "@ludensagent/execution/contracts";

import type { MinecraftActionResult } from "../actions/types.ts";
import { sameImplementationIdentity } from "./identity.ts";
import {
  toAdapterProgress,
  type MinecraftOperationLedger,
  type MinecraftOperationReportProgressInput,
} from "./ledger.ts";
import type { MinecraftOperationProgressEvent } from "./types.ts";

export interface MinecraftBaseActionRequest {
  readonly operationId: string;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly reservedEffects: readonly AdapterEffectDeclaration[];
  /**
   * Report one confirmed sub-step of this invocation. The ledger assigns
   * sequence/eventId and persists before subscribers see it.
   */
  readonly reportProgress?: (
    input: MinecraftOperationReportProgressInput,
  ) => Promise<MinecraftOperationProgressEvent>;
  readonly signal?: AbortSignal;
}

/**
 * One bounded Base result. The receipt is the B05 evidence chain; `output` is
 * the stable domain value declared by the Base Skill's output contract. An
 * implementation without a domain value returns the receipt in the B06 shape,
 * which the ledger keeps as the historical output.
 */
export interface MinecraftBaseActionOutcome {
  readonly receipt: MinecraftActionResult;
  readonly output?: unknown;
}

export type MinecraftBaseInvocationResult =
  | MinecraftActionResult
  | MinecraftBaseActionOutcome;

/** Shape-only admission performed before any durable dispatch record exists. */
export type MinecraftBaseInputValidation =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      /** Field path when the reader identified one, for example `position.x`. */
      readonly field?: string;
    };

/**
 * Adapter-native B06 base operation. `invoke` maps trusted inputs onto the
 * existing bounded primitives and returns their receipt; it must not choose a
 * target or strategy of its own.
 */
export interface MinecraftBaseActionImplementation {
  readonly identity: BaseImplementationIdentity;
  readonly readOnly?: boolean;
  declareEffects?(
    inputs: Readonly<Record<string, unknown>>
  ): readonly AdapterEffectDeclaration[];
  /**
   * Rejects malformed inputs before the ledger records a dispatch boundary.
   * Range, reach and world preconditions stay with the B05 primitive so they
   * produce their own receipt.
   */
  validateInputs?(
    inputs: Readonly<Record<string, unknown>>
  ): MinecraftBaseInputValidation;
  invoke(request: MinecraftBaseActionRequest): Promise<MinecraftBaseInvocationResult>;
}

export interface MinecraftOperationPortOptions {
  readonly binding: ExecutionBindingRef;
  readonly ledger: MinecraftOperationLedger;
  readonly implementations: readonly MinecraftBaseActionImplementation[];
  readonly getEnvironment: (signal?: AbortSignal) => Promise<AdapterEnvironmentSnapshot>;
  readonly now: () => number;
  /**
   * Bounded handoff wait (ms) when a new operation arrives after the currently
   * running operation has emitted a `near_end` milestone. Defaults to 4_000 ms.
   */
  readonly nearEndHandoffTimeoutMs?: number;
}

const DEFAULT_NEAR_END_HANDOFF_TIMEOUT_MS = 4_000;

interface ActivePortOperation {
  readonly operationId: string;
  nearEndObserved: boolean;
  waitingHandoff: boolean;
  readonly settled: Promise<AdapterOperationResult>;
}

function waitForHandoff(
  active: ActivePortOperation,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<
  | { readonly kind: "settled"; readonly result: AdapterOperationResult }
  | { readonly kind: "timeout" }
  | { readonly kind: "aborted" }
> {
  if (signal?.aborted) {
    return Promise.resolve({ kind: "aborted" });
  }
  return new Promise((resolve) => {
    let finished = false;
    const finish = (
      outcome:
        | { readonly kind: "settled"; readonly result: AdapterOperationResult }
        | { readonly kind: "timeout" }
        | { readonly kind: "aborted" }
    ): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = (): void => finish({ kind: "aborted" });
    const timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    void active.settled.then((result) => finish({ kind: "settled", result }));
  });
}

function rejectedResult(
  operationId: string,
  code: string,
  message: string,
  now: number
): AdapterOperationResult {
  return Object.freeze({
    operationId,
    status: "rejected",
    summary: message,
    observedAt: now,
    evidence: Object.freeze([]),
    consumedEffects: Object.freeze([]),
    effectsKnown: true,
    error: Object.freeze({ code, message }),
  });
}

export function createMinecraftOperationPort(
  options: MinecraftOperationPortOptions
): SkillAdapterPort {
  const binding = Object.freeze({
    portId: options.binding.portId,
    scopeId: options.binding.scopeId,
  });
  const handoffTimeoutMs =
    options.nearEndHandoffTimeoutMs ?? DEFAULT_NEAR_END_HANDOFF_TIMEOUT_MS;
  if (!Number.isInteger(handoffTimeoutMs) || handoffTimeoutMs <= 0) {
    throw new RangeError("nearEndHandoffTimeoutMs must be a positive integer");
  }
  const activeOperations = new Set<ActivePortOperation>();

  function findImplementation(
    identity: BaseImplementationIdentity
  ): MinecraftBaseActionImplementation | null {
    for (const implementation of options.implementations) {
      if (sameImplementationIdentity(implementation.identity, identity)) {
        return implementation;
      }
    }
    return null;
  }

  function wrap(raw: MinecraftBaseActionImplementation): BaseSkillImplementation {
    return Object.freeze({
      identity: Object.freeze({ ...raw.identity }),
      ...(raw.readOnly === true ? { readOnly: true } : {}),
      ...(raw.declareEffects === undefined
        ? {}
        : {
            declareEffects: (inputs: Readonly<Record<string, unknown>>) =>
              raw.declareEffects?.(inputs) ?? [],
          }),
      invoke: async (request: AdapterOperationRequest): Promise<AdapterOperationResult> => {
        if (
          typeof request.operationId !== "string" ||
          request.operationId.length === 0
        ) {
          return rejectedResult(
            String(request.operationId ?? ""),
            "invalid_operation_id",
            "the operation id must be a non-empty string",
            options.now()
          );
        }
        if (!sameImplementationIdentity(request.implementation, raw.identity)) {
          return rejectedResult(
            request.operationId,
            "implementation_conflict",
            "the requested implementation identity does not match this operation",
            options.now()
          );
        }
        let validation: MinecraftBaseInputValidation | undefined;
        try {
          validation = raw.validateInputs?.(request.inputs);
        } catch (error) {
          // A trusted implementation must not turn a shape-check defect into a
          // dispatched operation; nothing has run, so rejected is honest.
          return rejectedResult(
            request.operationId,
            "input_validation_error",
            `the implementation rejected its inputs: ${
              error instanceof Error ? error.message : String(error)
            }`,
            options.now()
          );
        }
        if (validation !== undefined && !validation.ok) {
          // Nothing was dispatched, so no durable record is created and the
          // same operationId may be evaluated again deterministically.
          return rejectedResult(
            request.operationId,
            validation.code,
            validation.message,
            options.now()
          );
        }

        // Single-slot sequential handoff: if an active operation already
        // emitted a `near_end` milestone so the Agent could plan its next
        // action while finishing, wait briefly for that operation to settle
        // instead of rejecting immediately with busy. Fail closed if another
        // handoff waiter already occupies the slot, or if the predecessor does
        // not complete cleanly or exceeds the handoff window.
        // Read-only observations can sample the body while a handoff is occupied.
        const predecessor = raw.readOnly === true ? undefined : [...activeOperations].find(
          (op) => op.operationId !== request.operationId && op.nearEndObserved
        );
        if (predecessor !== undefined) {
          if (predecessor.waitingHandoff) {
            return rejectedResult(
              request.operationId,
              "handoff_slot_occupied",
              `a queued handoff is already waiting for finishing operation ${predecessor.operationId}`,
              options.now()
            );
          }
          predecessor.waitingHandoff = true;
          try {
            const outcome = await waitForHandoff(
              predecessor,
              handoffTimeoutMs,
              request.signal
            );
            if (outcome.kind === "aborted") {
              return rejectedResult(
                request.operationId,
                "aborted_before_dispatch",
                "the queued handoff operation was aborted while waiting for the finishing operation",
                options.now()
              );
            }
            if (outcome.kind === "timeout") {
              return rejectedResult(
                request.operationId,
                "handoff_timeout",
                `the finishing operation ${predecessor.operationId} did not settle within the ${handoffTimeoutMs} ms handoff window`,
                options.now()
              );
            }
            if (outcome.result.status !== "completed") {
              return rejectedResult(
                request.operationId,
                "previous_operation_not_completed",
                `the finishing operation ${predecessor.operationId} ended with status ${outcome.result.status}; queued handoff aborted`,
                options.now()
              );
            }
          } finally {
            predecessor.waitingHandoff = false;
          }
        }

        let resolveSettled!: (result: AdapterOperationResult) => void;
        const settled = new Promise<AdapterOperationResult>((resolve) => {
          resolveSettled = resolve;
        });
        const current: ActivePortOperation = {
          operationId: request.operationId,
          nearEndObserved: false,
          waitingHandoff: false,
          settled,
        };
        activeOperations.add(current);
        try {
          const result = await options.ledger.invoke(
            {
              operationId: request.operationId,
              implementation: raw.identity,
              inputs: request.inputs,
              reservedEffects: request.reservedEffects,
              ...(request.signal === undefined ? {} : { signal: request.signal }),
            },
            (snapshot) => {
              const trackedReportProgress: typeof snapshot.reportProgress = async (
                progressInput
              ) => {
                if (progressInput.stage === "near_end") {
                  current.nearEndObserved = true;
                }
                return snapshot.reportProgress(progressInput);
              };
              return raw.invoke({
                operationId: request.operationId,
                inputs: snapshot.inputs,
                reservedEffects: snapshot.reservedEffects,
                reportProgress: trackedReportProgress,
                ...(request.signal === undefined ? {} : { signal: request.signal }),
              });
            }
          );
          resolveSettled(result);
          return result;
        } catch (error) {
          resolveSettled(
            rejectedResult(
              request.operationId,
              "invocation_error",
              error instanceof Error ? error.message : String(error),
              options.now()
            )
          );
          throw error;
        } finally {
          activeOperations.delete(current);
        }
      },
    });
  }

  return Object.freeze({
    binding,
    getEnvironment: options.getEnvironment,
    getBaseImplementation: async (
      identity: BaseImplementationIdentity
    ): Promise<BaseSkillImplementation | null> => {
      const raw = findImplementation(identity);
      return raw === null ? null : wrap(raw);
    },
    /**
     * Read-only input check before admission. It uses the template's reader
     * and never creates a ledger record, reserves an effect or invokes the
     * action; the admitted invoke path validates again.
     */
    validateInputs: async (
      request: AdapterInputValidationRequest
    ): Promise<AdapterInputValidationResult> => {
      const raw = findImplementation(request.implementation);
      if (raw === null) {
        return {
          valid: false,
          issues: [
            {
              path: "implementation",
              message: "the exact Base implementation is not bound",
            },
          ],
        };
      }
      if (raw.validateInputs === undefined) {
        return { valid: true, issues: [] };
      }
      const validation = raw.validateInputs(request.inputs);
      if (validation.ok) {
        return { valid: true, issues: [] };
      }
      return {
        valid: false,
        issues: [
          {
            path: validation.field ?? "inputs",
            message: validation.message,
          },
        ],
      };
    },
    getOperationStatus: (operationId: string, signal?: AbortSignal) =>
      options.ledger.lookup(operationId, signal),
    reserveEffect: (request: AdapterEffectReserveRequest) =>
      options.ledger.reserve(request),
    settleEffect: (request: AdapterEffectSettleRequest) =>
      options.ledger.settle(request),
    subscribeOperationProgress: (
      operationId: string,
      listener: (event: AdapterOperationProgress) => void
    ) =>
      options.ledger.subscribeProgress(operationId, (event) =>
        listener(toAdapterProgress(operationId, event))
      ),
    readOperationProgress: (
      request: AdapterOperationProgressReplayRequest,
      signal?: AbortSignal
    ): Promise<AdapterOperationProgressReplay> =>
      options.ledger.readProgress(request, signal),
  });
}
