/**
 * Trusted binding map: L6 BaseRegistration <-> package declaration <-> the
 * adapter template that executes it.
 *
 * A registration is the identity authority; the declaration proves the
 * package claim; the template is the builtin code. All three must agree
 * exactly. A template has no five-field identity until a registration exists,
 * and the plan refuses ambiguous or undeclared registrations instead of
 * guessing which implementation should run.
 */

import type {
  BaseRegistration,
  ImplementationBinding,
} from "@ludensagent/capabilities/registry/types";
import type { BaseImplementationIdentity } from "@ludensagent/execution/contracts";

import type { MinecraftBaseActionImplementation } from "../operations/port.ts";
import {
  sameContractRef,
  sameImplementationBinding,
} from "./comparison.ts";
import type { ParsedMinecraftBaseDeclaration } from "./declaration.ts";
import {
  minecraftBaseDefinitionIdentity,
  minecraftBaseProviderRegistrationRevision,
} from "./revision.ts";
import type { MinecraftBaseTemplate } from "./templates.ts";

export type MinecraftBaseBindingErrorCode =
  | "invalid_provider_id"
  | "duplicate_template"
  | "duplicate_declaration"
  | "duplicate_registration"
  | "duplicate_identity"
  | "registration_missing"
  | "unexpected_registration"
  | "registration_mismatch"
  | "provider_mismatch"
  | "revision_mismatch"
  | "template_missing";

export class MinecraftBaseBindingError extends Error {
  readonly code: MinecraftBaseBindingErrorCode;

  constructor(code: MinecraftBaseBindingErrorCode, message: string) {
    super(message);
    this.name = "MinecraftBaseBindingError";
    this.code = code;
  }
}

export interface MinecraftBaseBinding {
  readonly declaration: ParsedMinecraftBaseDeclaration;
  readonly registration: BaseRegistration;
  readonly template: MinecraftBaseTemplate;
  readonly identity: BaseImplementationIdentity;
}

export interface MinecraftBaseBindingPlanInput {
  /**
   * Trusted composition provider identity. The binding plan recomputes the
   * L3-C revision and rejects a registration owned by any other provider.
   * Package data and manifest fields never supply this value.
   */
  readonly providerId: string;
  readonly declarations: readonly ParsedMinecraftBaseDeclaration[];
  readonly registrations: readonly BaseRegistration[];
  readonly templates: readonly MinecraftBaseTemplate[];
}

function logicalKey(ref: {
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
}): string {
  return `${ref.namespace}/${ref.skillId}@${ref.version}`;
}

function tripleKey(value: ImplementationBinding): string {
  return `${value.bindingKey}\u0000${value.implementationId}\u0000${value.implementationVersion}`;
}

function identityKey(identity: BaseImplementationIdentity): string {
  return [
    identity.registrationId,
    identity.providerRegistrationRevision,
    identity.bindingKey,
    identity.implementationId,
    identity.implementationVersion,
  ].join("\u0000");
}

/**
 * Builds the exact binding set. Every declaration must have one matching
 * registration, every registration must be declared, and every binding must
 * find exactly one template. Inactive registrations remain bindable so old
 * fixed descriptions keep working; they are never reactivated here.
 */
export function planMinecraftBaseBindings(
  input: MinecraftBaseBindingPlanInput
): readonly MinecraftBaseBinding[] {
  if (
    typeof input.providerId !== "string" ||
    input.providerId.trim().length === 0
  ) {
    throw new MinecraftBaseBindingError(
      "invalid_provider_id",
      "the binding plan requires a trusted composition providerId"
    );
  }
  const templates = new Map<string, MinecraftBaseTemplate>();
  for (const template of input.templates) {
    const key = tripleKey(template);
    if (templates.has(key)) {
      throw new MinecraftBaseBindingError(
        "duplicate_template",
        `template ${template.implementationId}@${template.implementationVersion} is declared twice`
      );
    }
    templates.set(key, template);
  }

  const declarations = new Map<
    string,
    { declaration: ParsedMinecraftBaseDeclaration; contentHash: string }
  >();
  for (const declaration of input.declarations) {
    const identity = minecraftBaseDefinitionIdentity(declaration);
    const key = logicalKey(identity.ref);
    if (declarations.has(key)) {
      throw new MinecraftBaseBindingError(
        "duplicate_declaration",
        `declaration ${identity.ref.skillId}@${identity.ref.version} is declared twice`
      );
    }
    declarations.set(key, {
      declaration,
      contentHash: identity.contentHash,
    });
  }

  const registrations = new Map<string, BaseRegistration>();
  for (const registration of input.registrations) {
    const key = logicalKey(registration.ref);
    if (registrations.has(key)) {
      throw new MinecraftBaseBindingError(
        "duplicate_registration",
        `registration ${registration.registrationId} is declared twice`
      );
    }
    registrations.set(key, registration);
  }

  const bindings: MinecraftBaseBinding[] = [];
  const seenIdentities = new Set<string>();
  for (const [key, entry] of declarations) {
    const registration = registrations.get(key);
    if (registration === undefined) {
      throw new MinecraftBaseBindingError(
        "registration_missing",
        `declaration ${entry.declaration.definition.skillId}@${entry.declaration.definition.version} has no L6 registration`
      );
    }
    if (registration.ref.contentHash !== entry.contentHash) {
      throw new MinecraftBaseBindingError(
        "registration_mismatch",
        `registration ${registration.registrationId} contentHash differs from the declaration; publish a new Skill version`
      );
    }
    if (
      !sameImplementationBinding(
        registration.implementation,
        entry.declaration.implementation
      )
    ) {
      throw new MinecraftBaseBindingError(
        "registration_mismatch",
        `registration ${registration.registrationId} binding does not match the declaration`
      );
    }
    if (
      !sameContractRef(
        registration.contract,
        entry.declaration.definition.execution.contract
      )
    ) {
      throw new MinecraftBaseBindingError(
        "registration_mismatch",
        `registration ${registration.registrationId} contract does not match the declaration execution contract`
      );
    }
    if (registration.providerId !== input.providerId) {
      throw new MinecraftBaseBindingError(
        "provider_mismatch",
        `registration ${registration.registrationId} belongs to provider ${registration.providerId}, not ${input.providerId}`
      );
    }
    const expectedRevision = minecraftBaseProviderRegistrationRevision({
      providerId: input.providerId,
      definition: entry.declaration.definition,
      implementation: entry.declaration.implementation,
      contentHash: entry.contentHash,
    });
    if (registration.providerRegistrationRevision !== expectedRevision) {
      throw new MinecraftBaseBindingError(
        "revision_mismatch",
        `registration ${registration.registrationId} revision does not match the L3-C declaration revision`
      );
    }
    if (registration.registrationId.length === 0) {
      throw new MinecraftBaseBindingError(
        "registration_mismatch",
        `registration ${registration.registrationId} has an empty registration id`
      );
    }
    const template = templates.get(tripleKey(registration.implementation));
    if (template === undefined) {
      throw new MinecraftBaseBindingError(
        "template_missing",
        `no adapter template provides ${registration.implementation.implementationId}@${registration.implementation.implementationVersion}`
      );
    }
    const identity: BaseImplementationIdentity = Object.freeze({
      registrationId: registration.registrationId,
      providerRegistrationRevision: registration.providerRegistrationRevision,
      bindingKey: registration.implementation.bindingKey,
      implementationId: registration.implementation.implementationId,
      implementationVersion: registration.implementation.implementationVersion,
    });
    // Defensive invariant: with the verified content-addressed revision and
    // L6-derived registrationId, two valid registrations cannot collide. The
    // adapter constructor also rejects duplicate identities before they are
    // injected, so this branch is a second guard rather than a normal path.
    const keyOfIdentity = identityKey(identity);
    if (seenIdentities.has(keyOfIdentity)) {
      throw new MinecraftBaseBindingError(
        "duplicate_identity",
        `two bindings resolve to the same five-field identity ${registration.registrationId}`
      );
    }
    seenIdentities.add(keyOfIdentity);
    bindings.push(
      Object.freeze({
        declaration: entry.declaration,
        registration,
        template,
        identity,
      })
    );
  }

  for (const key of registrations.keys()) {
    if (!declarations.has(key)) {
      throw new MinecraftBaseBindingError(
        "unexpected_registration",
        `registration ${registrations.get(key)?.registrationId ?? key} has no package declaration`
      );
    }
  }

  return Object.freeze(bindings);
}

/**
 * Materializes the exact five-field implementations the adapter injects.
 * The template's behavior is shared; only its identity differs per
 * registration, which is what allows old and new registrations to coexist.
 */
export function createMinecraftBaseImplementations(
  bindings: readonly MinecraftBaseBinding[]
): readonly MinecraftBaseActionImplementation[] {
  const implementations = bindings.map((binding) => {
    const { template } = binding;
    const declareEffects = template.declareEffects;
    const validateInputs = template.validateInputs;
    return Object.freeze({
      identity: binding.identity,
      ...(template.readOnly === true ? { readOnly: true } : {}),
      ...(declareEffects === undefined
        ? {}
        : {
            declareEffects: (inputs: Readonly<Record<string, unknown>>) =>
              declareEffects(inputs),
          }),
      ...(validateInputs === undefined
        ? {}
        : {
            validateInputs: (inputs: Readonly<Record<string, unknown>>) =>
              validateInputs(inputs),
          }),
      invoke: (request: Parameters<MinecraftBaseTemplate["invoke"]>[0]) =>
        template.invoke(request),
    });
  });
  return Object.freeze(implementations);
}
