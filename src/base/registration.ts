/**
 * Trusted composition seam for L6 Base registration and validation.
 *
 * This module prepares exact L6 inputs and delegates every mutation to the
 * existing Registry facade. It owns no Registry, revision counter or disable
 * set. Registration, evidence recording and publication stay separate,
 * explicit operations; importing or planning performs no write.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  RegistryError,
  type ExactSkillView,
  type MutationOutcome,
  type RecordValidationInput,
  type RegisterBaseInput,
  type RegistryContext,
  type RegistrySkillSummary,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import type { BaseRegistration } from "@ludensagent/capabilities/registry/types";
import type { ContractResolver } from "@ludensagent/capabilities/validation/contracts";
import {
  createSkillValidator,
  type SkillValidationOutcome,
  type SkillValidator,
} from "@ludensagent/capabilities/validation/validator";

import {
  sameContractRef,
  sameImplementationBinding,
} from "./comparison.ts";
import type { ParsedMinecraftBaseDeclaration } from "./declaration.ts";
import {
  minecraftBaseDefinitionIdentity,
  minecraftBaseProviderRegistrationRevision,
} from "./revision.ts";

export type MinecraftBaseRegistrationErrorCode =
  | "provider_identity_missing"
  | "revision_unavailable"
  | "version_conflict"
  | "registration_conflict"
  | "registration_inactive"
  | "registration_failed"
  | "mutation_id_missing"
  | "duplicate_mutation_id"
  | "base_registration_missing"
  | "validation_mismatch"
  | "plan_mismatch";

export class MinecraftBaseRegistrationError extends Error {
  readonly code: MinecraftBaseRegistrationErrorCode;
  override readonly cause?: unknown;

  constructor(
    code: MinecraftBaseRegistrationErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message);
    this.name = "MinecraftBaseRegistrationError";
    this.code = code;
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export type MinecraftBaseRegistrationDecision =
  | { readonly kind: "register"; readonly expectedRevision: number }
  | { readonly kind: "satisfied"; readonly registration: BaseRegistration }
  | { readonly kind: "conflict"; readonly reason: string }
  | {
      readonly kind: "inactive";
      readonly registration: BaseRegistration;
      readonly reason: string;
    };

export interface MinecraftBaseRegistrationPlanItem {
  readonly declaration: ParsedMinecraftBaseDeclaration;
  readonly ref: SkillRef;
  readonly contentHash: string;
  readonly providerRegistrationRevision: string;
  readonly decision: MinecraftBaseRegistrationDecision;
}

export interface MinecraftBaseRegistrationPlanInput {
  readonly registry: SkillRegistry;
  readonly context: RegistryContext;
  readonly declarations: readonly ParsedMinecraftBaseDeclaration[];
}

export interface MinecraftBaseRegisteredEntry {
  readonly ref: SkillRef;
  readonly contentHash: string;
  readonly outcome: MutationOutcome;
}

export interface MinecraftBaseSatisfiedEntry {
  readonly ref: SkillRef;
  readonly registration: BaseRegistration;
}

export interface MinecraftBaseRegistrationApplyReport {
  readonly registered: readonly MinecraftBaseRegisteredEntry[];
  readonly satisfied: readonly MinecraftBaseSatisfiedEntry[];
}

export interface MinecraftBaseRegistrationApplyInput {
  readonly registry: SkillRegistry;
  readonly context: RegistryContext;
  readonly plan: readonly MinecraftBaseRegistrationPlanItem[];
  /** Trusted, stable per-registration mutation id. Package data never supplies it. */
  readonly mutationIdFor: (
    declaration: ParsedMinecraftBaseDeclaration
  ) => string;
}

function providerIdOf(context: RegistryContext): string {
  if (
    typeof context.providerId !== "string" ||
    context.providerId.trim().length === 0
  ) {
    throw new MinecraftBaseRegistrationError(
      "provider_identity_missing",
      "registering a Base Skill requires a trusted composition providerId"
    );
  }
  return context.providerId;
}

function isNotFound(error: unknown): boolean {
  return error instanceof RegistryError && error.code === "not_found";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function planMismatch(
  message: string,
  options?: { cause?: unknown }
): MinecraftBaseRegistrationError {
  return new MinecraftBaseRegistrationError("plan_mismatch", message, options);
}

async function readExactOrNull(
  registry: SkillRegistry,
  ref: SkillRef,
  context: RegistryContext
): Promise<ExactSkillView | null> {
  try {
    return await registry.getExact(ref, context);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * The current aggregate revision for one logical Skill. It is always read from
 * the Registry; a read failure fails closed instead of guessing zero.
 */
async function currentAggregateRevision(
  registry: SkillRegistry,
  context: RegistryContext,
  namespace: string,
  skillId: string
): Promise<number> {
  let summaries: readonly RegistrySkillSummary[];
  try {
    summaries = await registry.listAuthorized({ namespaces: [namespace] }, context);
  } catch (error) {
    throw new MinecraftBaseRegistrationError(
      "revision_unavailable",
      `the aggregate revision for ${namespace}/${skillId} could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error }
    );
  }
  const summary = summaries.find(
    (entry) => entry.namespace === namespace && entry.skillId === skillId
  );
  if (summary === undefined) return 0;
  try {
    const view = await registry.getExact(
      {
        namespace: summary.namespace,
        skillId: summary.skillId,
        version: summary.version,
        contentHash: summary.contentHash,
      },
      context
    );
    return view.aggregateRevision;
  } catch (error) {
    throw new MinecraftBaseRegistrationError(
      "revision_unavailable",
      `the aggregate revision for ${namespace}/${skillId} could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error }
    );
  }
}

/**
 * Reads the current state for every declaration. The plan never mutates; a
 * conflict or inactive registration is reported so the composition can fail
 * closed before any write.
 */
export async function planMinecraftBaseRegistrations(
  input: MinecraftBaseRegistrationPlanInput
): Promise<readonly MinecraftBaseRegistrationPlanItem[]> {
  const providerId = providerIdOf(input.context);
  const items: MinecraftBaseRegistrationPlanItem[] = [];
  for (const declaration of input.declarations) {
    const identity = minecraftBaseDefinitionIdentity(declaration);
    const providerRegistrationRevision = minecraftBaseProviderRegistrationRevision({
      providerId,
      definition: declaration.definition,
      implementation: declaration.implementation,
      contentHash: identity.contentHash,
    });
    const base = {
      declaration,
      ref: identity.ref,
      contentHash: identity.contentHash,
      providerRegistrationRevision,
    } as const;

    const existing = await readExactOrNull(
      input.registry,
      identity.ref,
      input.context
    );
    if (existing !== null) {
      const registration = existing.baseRegistration;
      if (registration === null) {
        items.push({
          ...base,
          decision: {
            kind: "conflict",
            reason:
              "the exact definition exists without a base registration",
          },
        });
        continue;
      }
      if (registration.providerId !== providerId) {
        items.push({
          ...base,
          decision: {
            kind: "conflict",
            reason: `the registration belongs to provider ${registration.providerId}, not ${providerId}`,
          },
        });
        continue;
      }
      if (
        registration.providerRegistrationRevision !==
        providerRegistrationRevision
      ) {
        items.push({
          ...base,
          decision: {
            kind: "conflict",
            reason:
              "the existing registration revision differs from the declaration; publish a new Skill version",
          },
        });
        continue;
      }
      if (
        !sameContractRef(
          registration.contract,
          declaration.definition.execution.contract
        )
      ) {
        items.push({
          ...base,
          decision: {
            kind: "conflict",
            reason: "the existing registration contract differs from the declaration",
          },
        });
        continue;
      }
      if (
        !sameImplementationBinding(
          registration.implementation,
          declaration.implementation
        )
      ) {
        items.push({
          ...base,
          decision: {
            kind: "conflict",
            reason: "the existing registration binding differs from the declaration",
          },
        });
        continue;
      }
      if (registration.status !== "registered") {
        items.push({
          ...base,
          decision: {
            kind: "inactive",
            registration,
            reason: `the registration status is ${registration.status}; reinstall does not reactivate it`,
          },
        });
        continue;
      }
      items.push({
        ...base,
        decision: { kind: "satisfied", registration },
      });
      continue;
    }

    let summaries: readonly RegistrySkillSummary[];
    try {
      summaries = await input.registry.listAuthorized(
        { namespaces: [declaration.definition.namespace] },
        input.context
      );
    } catch (error) {
      throw new MinecraftBaseRegistrationError(
        "revision_unavailable",
        `the catalog could not be read: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error }
      );
    }
    const sameSkill = summaries.filter(
      (entry) => entry.skillId === declaration.definition.skillId
    );
    const sameVersion = sameSkill.filter(
      (entry) => entry.version === declaration.definition.version
    );
    if (sameVersion.length > 0) {
      items.push({
        ...base,
        decision: {
          kind: "conflict",
          reason:
            sameVersion.some((entry) => entry.contentHash !== identity.contentHash)
              ? "the same Skill version is already registered with different content; a new Skill version is required"
              : "the exact definition is visible but has no active base registration",
        },
      });
      continue;
    }
    let expectedRevision: number;
    try {
      expectedRevision =
        sameSkill.length === 0
          ? 0
          : await currentAggregateRevision(
              input.registry,
              input.context,
              declaration.definition.namespace,
              declaration.definition.skillId
            );
    } catch (error) {
      items.push({
        ...base,
        decision: {
          kind: "conflict",
          reason:
            error instanceof Error
              ? error.message
              : "the aggregate revision is unavailable",
        },
      });
      continue;
    }
    items.push({
      ...base,
      decision: { kind: "register", expectedRevision },
    });
  }
  return Object.freeze(items.map(freezePlanItem));
}

function freezePlanItem(
  item: MinecraftBaseRegistrationPlanItem
): MinecraftBaseRegistrationPlanItem {
  return Object.freeze({
    ...item,
    decision: Object.freeze(item.decision),
  });
}

/**
 * Re-derives the exact ref, contentHash and L3-C revision from the plan's
 * declaration. The plan is data a caller can copy or rebuild, so apply treats
 * it as untrusted input and validates it before the first Registry mutation.
 */
function assertPlanIntegrity(
  item: MinecraftBaseRegistrationPlanItem,
  providerId: string
): void {
  if (
    !isRecord(item) ||
    !isRecord(item.ref) ||
    !isRecord(item.declaration) ||
    !isRecord(item.declaration.definition) ||
    !isRecord(item.declaration.implementation)
  ) {
    throw planMismatch("the plan item does not have the expected shape");
  }
  const label = `${String(item.declaration.definition.skillId)}@${String(
    item.declaration.definition.version
  )}`;
  let identity;
  try {
    identity = minecraftBaseDefinitionIdentity(item.declaration);
  } catch (error) {
    throw planMismatch(`${label}: the plan declaration is invalid`, {
      cause: error,
    });
  }
  const sameRef =
    identity.ref.namespace === item.ref.namespace &&
    identity.ref.skillId === item.ref.skillId &&
    identity.ref.version === item.ref.version &&
    identity.ref.contentHash === item.ref.contentHash;
  if (!sameRef || identity.contentHash !== item.contentHash) {
    throw planMismatch(
      `${label}: plan ref or contentHash does not match the declaration`
    );
  }
  const expectedRevision = minecraftBaseProviderRegistrationRevision({
    providerId,
    definition: item.declaration.definition,
    implementation: item.declaration.implementation,
    contentHash: identity.contentHash,
  });
  if (expectedRevision !== item.providerRegistrationRevision) {
    throw planMismatch(
      `${label}: plan revision does not match the L3-C declaration revision`
    );
  }

  const decision = item.decision;
  if (!isRecord(decision)) {
    throw planMismatch(`${label}: the plan decision must be an object`);
  }
  if (decision.kind === "register") {
    if (
      typeof decision.expectedRevision !== "number" ||
      !Number.isInteger(decision.expectedRevision) ||
      decision.expectedRevision < 0
    ) {
      throw planMismatch(
        `${label}: a register decision requires a non-negative integer expectedRevision`
      );
    }
    return;
  }
  if (decision.kind === "conflict") {
    if (typeof decision.reason !== "string") {
      throw planMismatch(`${label}: a conflict decision requires a reason`);
    }
    return;
  }
  if (decision.kind !== "satisfied" && decision.kind !== "inactive") {
    throw planMismatch(`${label}: unknown plan decision`);
  }
  if (!isRecord(decision.registration)) {
    throw planMismatch(
      `${label}: a ${decision.kind} decision requires a registration object`
    );
  }
  const registration = decision.registration;
  if (
    !isRecord(registration.ref) ||
    !isRecord(registration.implementation) ||
    !isRecord(registration.contract)
  ) {
    throw planMismatch(`${label}: the plan registration has an invalid shape`);
  }
  const sameRegistrationRef =
    registration.ref.namespace === item.ref.namespace &&
    registration.ref.skillId === item.ref.skillId &&
    registration.ref.version === item.ref.version &&
    registration.ref.contentHash === item.ref.contentHash;
  if (
    !sameRegistrationRef ||
    registration.providerId !== providerId ||
    registration.providerRegistrationRevision !== item.providerRegistrationRevision ||
    !sameImplementationBinding(
      registration.implementation,
      item.declaration.implementation
    ) ||
    !sameContractRef(
      registration.contract,
      item.declaration.definition.execution.contract
    ) ||
    typeof registration.registrationId !== "string" ||
    registration.registrationId.length === 0
  ) {
    throw planMismatch(
      `${label}: plan registration does not match the declaration or trusted provider`
    );
  }
  if (
    (decision.kind === "satisfied" && registration.status !== "registered") ||
    (decision.kind === "inactive" && registration.status === "registered")
  ) {
    throw planMismatch(
      `${label}: plan decision disagrees with the registration status`
    );
  }
}

/**
 * A satisfied/inactive decision is a snapshot. Re-read the exact registration
 * before reporting it so a plan copied before a lifecycle change fails closed
 * instead of claiming a state the Registry no longer has.
 */
async function assertLiveRegistration(
  registry: SkillRegistry,
  context: RegistryContext,
  item: MinecraftBaseRegistrationPlanItem,
  providerId: string
): Promise<void> {
  if (
    item.decision.kind !== "satisfied" &&
    item.decision.kind !== "inactive"
  ) {
    return;
  }
  const label = `${item.ref.skillId}@${item.ref.version}`;
  let live: ExactSkillView | null;
  try {
    live = await readExactOrNull(registry, item.ref, context);
  } catch (error) {
    throw planMismatch(
      `${label}: the exact registration could not be re-read`,
      { cause: error }
    );
  }
  if (live === null || live.baseRegistration === null) {
    throw planMismatch(`${label}: the exact registration is no longer present`);
  }
  const planned = item.decision.registration;
  const actual = live.baseRegistration;
  if (
    actual.registrationId !== planned.registrationId ||
    actual.ref.namespace !== planned.ref.namespace ||
    actual.ref.skillId !== planned.ref.skillId ||
    actual.ref.version !== planned.ref.version ||
    actual.ref.contentHash !== planned.ref.contentHash ||
    actual.providerId !== providerId ||
    actual.providerRegistrationRevision !==
      planned.providerRegistrationRevision ||
    !sameImplementationBinding(actual.implementation, planned.implementation) ||
    !sameContractRef(actual.contract, planned.contract) ||
    actual.status !== planned.status
  ) {
    throw planMismatch(
      `${label}: the registration changed after planning; re-plan`
    );
  }
}

/**
 * Applies a plan. Every conflict/inactive item fails closed before the first
 * mutation; a later Registry failure stops the batch and reports what was
 * already registered. Nothing is retried or repaired automatically.
 */
export async function applyMinecraftBaseRegistrations(
  input: MinecraftBaseRegistrationApplyInput
): Promise<MinecraftBaseRegistrationApplyReport> {
  const providerId = providerIdOf(input.context);
  for (const item of input.plan) {
    assertPlanIntegrity(item, providerId);
    await assertLiveRegistration(
      input.registry,
      input.context,
      item,
      providerId
    );
  }
  const registerItems = input.plan.filter(
    (item) => item.decision.kind === "register"
  );
  for (const item of input.plan) {
    if (item.decision.kind === "conflict") {
      throw new MinecraftBaseRegistrationError(
        "registration_conflict",
        `${item.ref.skillId}@${item.ref.version}: ${item.decision.reason}`
      );
    }
    if (item.decision.kind === "inactive") {
      throw new MinecraftBaseRegistrationError(
        "registration_inactive",
        `${item.ref.skillId}@${item.ref.version}: ${item.decision.reason}`
      );
    }
  }

  const mutationIds = new Map<MinecraftBaseRegistrationPlanItem, string>();
  const seenMutationIds = new Set<string>();
  for (const item of registerItems) {
    const mutationId = input.mutationIdFor(item.declaration);
    if (typeof mutationId !== "string" || mutationId.trim().length === 0) {
      throw new MinecraftBaseRegistrationError(
        "mutation_id_missing",
        `a stable mutation id is required for ${item.ref.skillId}@${item.ref.version}`
      );
    }
    if (seenMutationIds.has(mutationId)) {
      throw new MinecraftBaseRegistrationError(
        "duplicate_mutation_id",
        `mutation id ${mutationId} is reused for different registrations`
      );
    }
    seenMutationIds.add(mutationId);
    mutationIds.set(item, mutationId);
  }

  const registered: MinecraftBaseRegisteredEntry[] = [];
  const satisfied: MinecraftBaseSatisfiedEntry[] = [];
  for (const item of input.plan) {
    if (item.decision.kind === "satisfied") {
      satisfied.push({
        ref: item.ref,
        registration: item.decision.registration,
      });
      continue;
    }
    if (item.decision.kind !== "register") continue;
    const mutationId = mutationIds.get(item)!;
    let expectedRevision: number;
    let outcome: MutationOutcome;
    try {
      expectedRevision = await currentAggregateRevision(
        input.registry,
        input.context,
        item.ref.namespace,
        item.ref.skillId
      );
      outcome = await input.registry.registerBase(
        {
          definition: item.declaration.definition,
          providerRegistrationRevision: item.providerRegistrationRevision,
          contract: item.declaration.definition.execution.contract,
          implementation: item.declaration.implementation,
          mutationId,
          expectedRevision,
          declaredContentHash: item.contentHash,
        } satisfies RegisterBaseInput,
        input.context
      );
    } catch (error) {
      throw new MinecraftBaseRegistrationError(
        "registration_failed",
        `${item.ref.skillId}@${item.ref.version} could not be registered after ${registered.length} successful registration(s): ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error }
      );
    }
    registered.push({
      ref: item.ref,
      contentHash: item.contentHash,
      outcome,
    });
  }
  return Object.freeze({
    registered: Object.freeze(registered),
    satisfied: Object.freeze(satisfied),
  });
}

export interface MinecraftBaseValidationInput {
  readonly registry: SkillRegistry;
  readonly context: RegistryContext;
  readonly declaration: ParsedMinecraftBaseDeclaration;
  readonly contractResolver: ContractResolver;
  /** Trusted, stable per-validation mutation id. */
  readonly mutationId: string;
  readonly evidenceRefs?: readonly string[];
}

export interface MinecraftBaseValidationReport {
  readonly ref: SkillRef;
  readonly contentHash: string;
  readonly validation: SkillValidationOutcome;
  readonly record: MutationOutcome;
}

/**
 * Runs L6's real SkillValidator against the exact registered content and
 * records its actual outcome. It never fabricates a passed status and never
 * publishes a release.
 */
export async function recordMinecraftBaseValidation(
  input: MinecraftBaseValidationInput
): Promise<MinecraftBaseValidationReport> {
  if (
    typeof input.mutationId !== "string" ||
    input.mutationId.trim().length === 0
  ) {
    throw new MinecraftBaseRegistrationError(
      "mutation_id_missing",
      "recording validation requires a stable mutation id"
    );
  }
  const identity = minecraftBaseDefinitionIdentity(input.declaration);
  let view: ExactSkillView;
  try {
    view = await input.registry.getExact(identity.ref, input.context);
  } catch (error) {
    if (isNotFound(error)) {
      throw new MinecraftBaseRegistrationError(
        "base_registration_missing",
        `${identity.ref.skillId}@${identity.ref.version} is not registered`,
        { cause: error }
      );
    }
    throw error;
  }
  if (view.baseRegistration === null) {
    throw new MinecraftBaseRegistrationError(
      "base_registration_missing",
      `${identity.ref.skillId}@${identity.ref.version} has no base registration`
    );
  }

  const validator: SkillValidator = createSkillValidator({
    reader: {
      getExact: (ref) => input.registry.getExact(ref, input.context),
    },
    contractResolver: input.contractResolver,
  });
  const validation = await validator.validate(identity.ref);
  if (
    validation.status === "valid" &&
    validation.contentHash !== identity.contentHash
  ) {
    throw new MinecraftBaseRegistrationError(
      "validation_mismatch",
      "the validator returned a different content hash than the registered ref"
    );
  }
  const recordInput: RecordValidationInput = {
    ref: identity.ref,
    validatorId: validation.validatorId,
    validatorVersion: validation.validatorVersion,
    status: validation.status === "valid" ? "passed" : "failed",
    diagnostics: validation.diagnostics.map(
      (diagnostic) =>
        `${diagnostic.code}@${diagnostic.path}: ${diagnostic.message}`
    ),
    ...(input.evidenceRefs === undefined
      ? {}
      : { evidenceRefs: input.evidenceRefs }),
    mutationId: input.mutationId,
    expectedRevision: view.aggregateRevision,
  };
  const record = await input.registry.recordValidation(
    recordInput,
    input.context
  );
  return Object.freeze({
    ref: identity.ref,
    contentHash: identity.contentHash,
    validation,
    record,
  });
}
