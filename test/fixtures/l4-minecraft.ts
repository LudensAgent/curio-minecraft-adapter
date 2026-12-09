/**
 * Minimal real-L4 fixture for B06.
 *
 * It builds the same fixed execution description shape the Ludens runtime
 * consumes, persists it through the public in-memory material store, and
 * starts the real execution runtime against the adapter's real B06 port.
 */

import { createHash } from "node:crypto";

import {
  computeFixedDescriptionFingerprint,
  type FixedExecutionDescription,
  type FixedExecutionNode,
} from "@ludensagent/capabilities/resolution/fixed-description";
import type { AdapterEnvironmentSnapshot } from "@ludensagent/execution/contracts";
import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
  deriveMaterialRef,
  type ExecutionMaterial,
  type ExecutionMaterialStore,
  type SkillGrantAuthority,
} from "@ludensagent/execution";
import type {
  BaseImplementationIdentity,
  ExecutionBindingRef,
  SkillAdapterPort,
  SkillExecutionStatus,
} from "@ludensagent/execution/contracts";

export const SESSION_ID = "session.b06";
const ORIGIN = {
  sessionId: SESSION_ID,
  turnId: "turn.b06",
  runId: "run.b06",
  toolCallId: "call.b06",
} as const;

export const ALLOW_ALL_GRANTS: SkillGrantAuthority = {
  async check(request) {
    return {
      allowed: true,
      grantRef: request.grantRef,
      allowedNamespaces: [...request.requiredNamespaces],
    };
  },
};

export interface L4Fixture {
  readonly runtime: ReturnType<typeof createSkillExecutionRuntime>;
  readonly store: ExecutionMaterialStore;
}

export function createL4Fixture(): L4Fixture {
  const store = createInMemoryExecutionMaterialStore();
  let ticks = 5_000;
  return {
    store,
    // Material updates must advance updatedAt; the seeded checkpoints below
    // use the material's creation time.
    runtime: createSkillExecutionRuntime({ store, clock: () => (ticks += 1) }),
  };
}

export interface BaseDescriptionInput {
  readonly namespace: string;
  readonly skillId: string;
  readonly implementation: BaseImplementationIdentity;
  readonly environment: AdapterEnvironmentSnapshot;
  readonly inputs: unknown;
  /** Exact L6 ref when the description comes from a real registration. */
  readonly ref?: FixedExecutionDescription["root"];
  /** Exact execution contract when the description comes from a real registration. */
  readonly contract?: { readonly id: string; readonly version: string };
}

export function baseDescription(input: BaseDescriptionInput): FixedExecutionDescription {
  const ref = input.ref ?? {
    namespace: input.namespace,
    skillId: input.skillId,
    version: "1.0.0",
    contentHash: `sha256:${"c".repeat(64)}`,
  };
  const node: FixedExecutionNode = {
    ref,
    kind: "base",
    gameVersionRequirement: {
      type: "exact",
      scheme: input.environment.gameVersion.scheme,
      value: input.environment.gameVersion.value,
    },
    versionMatch: { status: "compatible" },
    base: {
      registrationId: input.implementation.registrationId,
      providerId: "provider.minecraft",
      providerRegistrationRevision:
        input.implementation.providerRegistrationRevision,
      contract: input.contract ?? { id: "minecraft.b06.contract", version: "1" },
      implementation: {
        bindingKey: input.implementation.bindingKey,
        implementationId: input.implementation.implementationId,
        implementationVersion: input.implementation.implementationVersion,
      },
      bindingAvailability: "available",
    },
  };
  const body = {
    format: "ludens.fixed-execution" as const,
    schemaVersion: 1 as const,
    root: ref,
    closureFingerprint: `sha256:${"d".repeat(64)}`,
    order: [ref],
    nodes: [node],
    edges: [],
    inputs: input.inputs,
    environment: {
      actualGameVersion: input.environment.gameVersion,
      environmentRevision: input.environment.environmentRevision,
      allowedNamespaces: [ref.namespace],
    },
    authorization: {
      grantRef: "grant.b06",
      requiredNamespaces: [ref.namespace],
      allowedNamespaces: [ref.namespace],
    },
    budget: {
      request: {
        closureNodes: 1,
        maxDepth: 1,
        maxCalls: 2,
        maxLoopIterations: 1,
        runtimeEnforcementRequired: false,
      },
      granted: {
        budgetRef: "budget.b06",
        maxClosureNodes: 4,
        maxDepth: 2,
        maxCalls: 2,
        maxLoopIterations: 2,
      },
    },
    validator: { validatorId: "validator.minecraft", validatorVersion: "1" },
  };
  return {
    ...body,
    fingerprint: computeFixedDescriptionFingerprint(body),
  };
}

export async function createMaterial(input: {
  readonly description: FixedExecutionDescription;
  readonly binding: ExecutionBindingRef;
  readonly environment: AdapterEnvironmentSnapshot;
  readonly executionId: string;
  readonly store: ExecutionMaterialStore;
}): Promise<ExecutionMaterial> {
  const materialRef = deriveMaterialRef({
    sessionId: SESSION_ID,
    idempotencyKey: `origin:${input.executionId}`,
  });
  const material = createExecutionMaterial({
    materialRef,
    sessionId: SESSION_ID,
    origin: { ...ORIGIN, toolCallId: `${ORIGIN.toolCallId}-${input.executionId}` },
    description: input.description,
    binding: input.binding,
    environment: input.environment,
    clock: () => 5_000,
  });
  await input.store.create(material);
  return material;
}

export function operationIdFor(executionId: string): string {
  return `op_${createHash("sha256").update(`${executionId}|root`).digest("hex")}`;
}

export async function waitForTerminal(
  runtime: L4Fixture["runtime"],
  executionId: string
): Promise<SkillExecutionStatus | null> {
  const deadline = Date.now() + 3_000;
  for (;;) {
    const status = await runtime.getStatus(executionId);
    if (
      status !== null &&
      (status.status === "completed" ||
        status.status === "failed" ||
        status.status === "cancelled" ||
        status.status === "unknown")
    ) {
      return status.status;
    }
    if (Date.now() > deadline) return status?.status ?? null;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export async function startMaterial(
  fixture: L4Fixture,
  input: {
    readonly executionId: string;
    readonly material: ExecutionMaterial;
    readonly port: SkillAdapterPort;
  }
) {
  return fixture.runtime.start({
    executionId: input.executionId,
    materialRef: input.material.materialRef,
    adapter: input.port,
    grantAuthority: ALLOW_ALL_GRANTS,
  });
}
