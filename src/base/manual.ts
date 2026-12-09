/**
 * Trusted Base catalog -> B11 operation manuals.
 *
 * The descriptor is assembled from the exact L6 registration and definition,
 * the L3 contract definitions the validator resolved, the adapter template's
 * real semantics and the composition's effect budget. Nothing here is derived
 * from a file name, README prose or an old skill list. Generation is pure and
 * performs no registration, ingestion or game action.
 */

import type { BaseRegistration } from "@ludensagent/capabilities/registry/types";
import type {
  ContractDefinition,
  SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
import type {
  KnowledgeSourceAuthority,
  KnowledgeVerification,
} from "@ludensagent/cognitive-resources/knowledge/contracts";

import {
  DeclarationError,
  planOperationManuals,
  type BaseOperationManualDescriptor,
  type DeferredOperationManual,
  type GeneratedOperationManual,
  type KnowledgeDomainDeclaration,
  type OperationManualCatalogEntry,
} from "../knowledge/index.ts";
import type { MinecraftBaseBinding } from "./binding.ts";
import { minecraftBaseContractKey } from "./declaration.ts";

export type MinecraftBaseManualErrorCode =
  | "invalid_asset_id"
  | "duplicate_asset_id"
  | "missing_contract"
  | "invalid_input_contract"
  | "invalid_output_contract"
  | "game_version_not_exact";

export class MinecraftBaseManualError extends DeclarationError<MinecraftBaseManualErrorCode> {
  constructor(code: MinecraftBaseManualErrorCode, field: string, message: string) {
    super("MinecraftBaseManualError", code, field, message);
  }
}

export interface MinecraftBaseManualEntryInput {
  /** Trusted catalog identity; never derived from the operation name. */
  readonly assetId: string;
  readonly binding: MinecraftBaseBinding;
}

export interface MinecraftBaseManualPlanInput {
  readonly packageId: string;
  readonly domain: KnowledgeDomainDeclaration;
  readonly authority: KnowledgeSourceAuthority;
  readonly verification?: KnowledgeVerification;
  /** Trusted composition effect budget, already formatted for reading. */
  readonly effectBudget?: string;
  readonly contracts: ReadonlyMap<string, ContractDefinition>;
  readonly entries: readonly MinecraftBaseManualEntryInput[];
}

export interface MinecraftBaseManualPlan {
  readonly domain: KnowledgeDomainDeclaration;
  readonly entries: readonly OperationManualCatalogEntry[];
  readonly manuals: readonly GeneratedOperationManual[];
  readonly deferred: readonly DeferredOperationManual[];
}

function typeText(schema: SkillDataSchema, depth = 0): string {
  switch (schema.type) {
    case "string":
    case "number":
    case "boolean":
    case "null":
      return schema.type;
    case "array":
      return `array<${typeText(schema.items, depth + 1)}>`;
    case "object": {
      if (depth > 0) return "object";
      const fields = Object.entries(schema.fields).map(
        ([name, field]) => `${name}: ${typeText(field, depth + 1)}`
      );
      return `object {${fields.join(", ")}}`;
    }
  }
}

function inputFields(
  contract: ContractDefinition,
  constraints: Readonly<Record<string, string>> | undefined
): BaseOperationManualDescriptor["inputs"] {
  const schema = contract.input;
  if (schema.type !== "object") {
    throw new MinecraftBaseManualError(
      "invalid_input_contract",
      contract.ref.id,
      "the input contract must describe a closed object"
    );
  }
  return Object.entries(schema.fields).map(([name, field]) => {
    const parts = [
      constraints?.[name],
      field.type === "array" && field.maxItems !== undefined
        ? `at most ${field.maxItems} items`
        : undefined,
    ].filter((part): part is string => part !== undefined);
    return {
      name,
      type: typeText(field),
      required: schema.optional?.includes(name) !== true,
      ...(parts.length === 0 ? {} : { constraints: parts.join("; ") }),
    };
  });
}

function outputFields(contract: ContractDefinition): readonly string[] {
  const schema = contract.output;
  if (schema.type !== "object") {
    return [typeText(schema)];
  }
  return Object.entries(schema.fields).map(
    ([name, field]) =>
      `${name}: ${typeText(field)}${
        schema.optional?.includes(name) === true ? " (optional)" : ""
      }`
  );
}

function contractOf(
  contracts: ReadonlyMap<string, ContractDefinition>,
  ref: BaseRegistration["contract"]
): ContractDefinition {
  const definition = contracts.get(minecraftBaseContractKey(ref));
  if (definition === undefined) {
    throw new MinecraftBaseManualError(
      "missing_contract",
      `${ref.id}@${ref.version}`,
      "the trusted contract definition was not supplied"
    );
  }
  return definition;
}

/** One descriptor entirely derived from the trusted registration/catalog. */
export function projectMinecraftBaseManualDescriptor(input: {
  binding: MinecraftBaseBinding;
  contracts: ReadonlyMap<string, ContractDefinition>;
  effectBudget?: string;
}): BaseOperationManualDescriptor {
  const { declaration, registration, template } = input.binding;
  const inputContract = contractOf(
    input.contracts,
    declaration.definition.inputContract
  );
  const outputContract = contractOf(
    input.contracts,
    declaration.definition.outputContract
  );
  const requirement = declaration.definition.gameVersionRequirement;
  if (requirement.type !== "exact") {
    throw new MinecraftBaseManualError(
      "game_version_not_exact",
      "definition.gameVersionRequirement",
      "a manual requires one exact game version"
    );
  }
  return {
    operationName: template.operationName,
    purpose: declaration.definition.description,
    identity: {
      registrationId: registration.registrationId,
      providerRegistrationRevision: registration.providerRegistrationRevision,
      bindingKey: registration.implementation.bindingKey,
      implementationId: registration.implementation.implementationId,
      implementationVersion: registration.implementation.implementationVersion,
    },
    gameVersion: requirement.value,
    inputs: inputFields(inputContract, template.inputConstraints),
    preconditions: template.preconditions,
    effects: template.effects,
    ...(input.effectBudget === undefined
      ? {}
      : { effectBudget: input.effectBudget }),
    authorization: template.authorization,
    outputs: outputFields(outputContract),
    evidence: template.evidence,
    statusSemantics: template.statusSemantics,
    partialEvidenceSemantics: template.partialEvidenceSemantics,
    cancellation: template.cancellation,
    recovery: template.recovery,
    sourceContract: `${declaration.definition.execution.contract.id}@${declaration.definition.execution.contract.version}`,
  };
}

/**
 * Projects every trusted binding and runs the B11 planner. The caller still
 * owns explicit L5.2 ingestion; this function only produces declarations and
 * markdown.
 */
export function planMinecraftBaseManuals(
  input: MinecraftBaseManualPlanInput
): MinecraftBaseManualPlan {
  const seen = new Set<string>();
  const entries: OperationManualCatalogEntry[] = [];
  for (const entry of input.entries) {
    if (typeof entry.assetId !== "string" || entry.assetId.length === 0) {
      throw new MinecraftBaseManualError(
        "invalid_asset_id",
        "assetId",
        "must be a non-empty string"
      );
    }
    if (seen.has(entry.assetId)) {
      throw new MinecraftBaseManualError(
        "duplicate_asset_id",
        "assetId",
        `duplicate ${entry.assetId}`
      );
    }
    seen.add(entry.assetId);
    const descriptor = projectMinecraftBaseManualDescriptor({
      binding: entry.binding,
      contracts: input.contracts,
      ...(input.effectBudget === undefined
        ? {}
        : { effectBudget: input.effectBudget }),
    });
    entries.push({
      status: "available",
      assetId: entry.assetId,
      domainId: input.domain.domainId,
      authority: input.authority,
      ...(input.verification === undefined
        ? {}
        : { verification: input.verification }),
      descriptor,
    });
  }
  const plan = planOperationManuals({
    packageId: input.packageId,
    entries,
  });
  return {
    domain: input.domain,
    entries,
    manuals: plan.manuals,
    deferred: plan.deferred,
  };
}
