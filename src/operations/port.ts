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
  AdapterOperationProgress,
  AdapterOperationRequest,
  AdapterOperationResult,
  BaseImplementationIdentity,
  BaseSkillImplementation,
  ExecutionBindingRef,
  SkillAdapterPort,
} from "@ludens/execution/contracts";

import type { MinecraftActionResult } from "../actions/types.ts";
import { sameImplementationIdentity } from "./identity.ts";
import type {
  MinecraftOperationLedger,
  MinecraftOperationReportProgressInput,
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
 * Adapter-native B06 base operation. `invoke` maps trusted inputs onto the
 * existing bounded primitives and returns their receipt; it must not choose a
 * target or strategy of its own.
 */
export interface MinecraftBaseActionImplementation {
  readonly identity: BaseImplementationIdentity;
  declareEffects?(
    inputs: Readonly<Record<string, unknown>>
  ): readonly AdapterEffectDeclaration[];
  invoke(request: MinecraftBaseActionRequest): Promise<MinecraftActionResult>;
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
        listener({
          operationId,
          sequence: event.sequence,
          eventId: event.eventId,
          occurredAt: event.occurredAt,
          environmentRevision: event.environmentRevision,
          ...(event.stage === undefined ? {} : { stage: event.stage }),
          ...(event.fraction === undefined
            ? {}
            : { fraction: event.fraction }),
          summary: event.summary,
        })
      ),
  });
}
