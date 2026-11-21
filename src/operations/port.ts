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
} from "@ludens/execution/contracts";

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
        return options.ledger.invoke(
          {
            operationId: request.operationId,
            implementation: raw.identity,
            inputs: request.inputs,
            reservedEffects: request.reservedEffects,
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          },
          (snapshot) =>
            raw.invoke({
              operationId: request.operationId,
              inputs: snapshot.inputs,
              reservedEffects: snapshot.reservedEffects,
              reportProgress: snapshot.reportProgress,
              ...(request.signal === undefined ? {} : { signal: request.signal }),
            })
        );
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
