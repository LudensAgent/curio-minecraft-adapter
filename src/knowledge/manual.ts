/**
 * Deterministic Base-operation manuals.
 *
 * A manual is a projection of a trusted Base contract descriptor. The
 * generator never guesses inputs, effects, outputs or recovery semantics from
 * a file name, an old SKILL.md or README prose. When no real descriptor
 * exists, the operation stays deferred (`blocked_by_B12_contract`) and no
 * manual is produced.
 *
 * This module does not execute a Base implementation, register a Skill, call
 * an LLM, or touch a Knowledge store. The caller passes the generated content
 * to explicit L5.2 ingestion.
 */

import { createHash } from "node:crypto";

import type {
  AdapterOperationStatus,
  BaseImplementationIdentity,
} from "@ludensagent/execution/contracts";
import type {
  KnowledgeSourceAuthority,
  KnowledgeVerification,
} from "@ludensagent/cognitive-resources/knowledge/contracts";
import {
  AUTHORITIES,
  VERIFICATIONS,
  isOneOf,
} from "@ludensagent/cognitive-resources/knowledge/validation";

import type { KnowledgeAssetDeclaration } from "./assets.ts";
import {
  DeclarationError,
  asRecord,
  nonEmptyString,
} from "./validation.ts";

export const BLOCKED_BY_B12_CONTRACT = "blocked_by_B12_contract" as const;

const OPERATION_STATUSES = [
  "completed",
  "rejected",
  "failed",
  "unknown",
  "cancelled",
] as const satisfies readonly AdapterOperationStatus[];

export interface BaseOperationInputField {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly constraints?: string;
  readonly defaultValue?: string;
}

export interface BaseOperationEffectKey {
  readonly effectKey: string;
  readonly description?: string;
}

export interface BaseOperationStatusSemantic {
  readonly status: AdapterOperationStatus;
  readonly meaning: string;
}

/** Trusted descriptive projection supplied by B12's Base catalog. */
export interface BaseOperationManualDescriptor {
  readonly operationName: string;
  readonly purpose: string;
  readonly identity: BaseImplementationIdentity;
  readonly gameVersion: string;
  readonly inputs: readonly BaseOperationInputField[];
  readonly preconditions: readonly string[];
  readonly effects: readonly BaseOperationEffectKey[];
  readonly effectBudget?: string;
  readonly authorization: readonly string[];
  readonly outputs: readonly string[];
  readonly evidence: readonly string[];
  readonly statusSemantics: readonly BaseOperationStatusSemantic[];
  readonly partialEvidenceSemantics?: string;
  readonly cancellation: readonly string[];
  readonly recovery: readonly string[];
  readonly sourceContract: string;
}

export interface GeneratedOperationManual {
  readonly assetId: string;
  readonly domainId: string;
  readonly title: string;
  readonly canonicalId: string;
  readonly sourceRevision: string;
  /** SHA-256 of the normalized descriptor; detects version-less edits. */
  readonly descriptorDigest: string;
  readonly markdown: string;
  readonly declaration: KnowledgeAssetDeclaration;
}

export type OperationManualCatalogEntry =
  | {
      readonly status: "available";
      readonly assetId: string;
      readonly domainId: string;
      /** Supplied by the trusted catalog; the generator has no default. */
      readonly authority: KnowledgeSourceAuthority;
      readonly verification?: KnowledgeVerification;
      readonly descriptor: BaseOperationManualDescriptor;
    }
  | {
      readonly status: "deferred";
      readonly operationName: string;
      readonly reason: typeof BLOCKED_BY_B12_CONTRACT;
    };

export interface OperationManualPlanInput {
  readonly packageId: string;
  readonly entries: readonly OperationManualCatalogEntry[];
}

export interface DeferredOperationManual {
  readonly operationName: string;
  readonly reason: typeof BLOCKED_BY_B12_CONTRACT;
}

export interface OperationManualPlan {
  readonly manuals: readonly GeneratedOperationManual[];
  readonly deferred: readonly DeferredOperationManual[];
}

export class OperationManualError extends DeclarationError {
  constructor(code: string, field: string, message: string, assetId?: string) {
    super("OperationManualError", code, field, message, assetId);
  }
}

function fail(code: string, field: string, message: string, assetId?: string): never {
  throw new OperationManualError(code, field, message, assetId);
}

function requireString(
  value: unknown,
  field: string,
  code: string,
  assetId?: string
): string {
  const text = nonEmptyString(value);
  if (text === null) fail(code, field, "must be a non-empty string", assetId);
  return text;
}

function stringList(
  value: unknown,
  field: string,
  code: string,
  options: { readonly allowEmpty: boolean },
  assetId?: string
): readonly string[] {
  if (!Array.isArray(value)) fail(code, field, "must be an array", assetId);
  if (!options.allowEmpty && value.length === 0) {
    fail(code, field, "must not be empty", assetId);
  }
  return value.map((item, index) =>
    requireString(item, `${field}[${index}]`, code, assetId)
  );
}

/** The validated descriptor keeps the public shape; no parallel type. */
type ParsedDescriptor = BaseOperationManualDescriptor;

function parseDescriptor(
  value: unknown,
  assetId?: string
): ParsedDescriptor {
  const raw = asRecord(value, "descriptor");
  const operationName = requireString(
    raw.operationName,
    "operationName",
    "invalid_operation_name",
    assetId
  );
  const purpose = requireString(raw.purpose, "purpose", "invalid_purpose", assetId);
  const identity = asRecord(raw.identity, "identity");
  const parsedIdentity: BaseImplementationIdentity = {
    registrationId: requireString(
      identity.registrationId,
      "identity.registrationId",
      "invalid_identity",
      assetId
    ),
    providerRegistrationRevision: requireString(
      identity.providerRegistrationRevision,
      "identity.providerRegistrationRevision",
      "invalid_identity",
      assetId
    ),
    bindingKey: requireString(
      identity.bindingKey,
      "identity.bindingKey",
      "invalid_identity",
      assetId
    ),
    implementationId: requireString(
      identity.implementationId,
      "identity.implementationId",
      "invalid_identity",
      assetId
    ),
    implementationVersion: requireString(
      identity.implementationVersion,
      "identity.implementationVersion",
      "invalid_identity",
      assetId
    ),
  };
  const gameVersion = requireString(
    raw.gameVersion,
    "gameVersion",
    "invalid_game_version",
    assetId
  );

  if (!Array.isArray(raw.inputs)) {
    fail("invalid_inputs", "inputs", "must be an array", assetId);
  }
  const inputNames = new Set<string>();
  const inputs: BaseOperationInputField[] = (raw.inputs as readonly unknown[]).map(
    (value, index) => {
      const field = asRecord(value, `inputs[${index}]`);
      const name = requireString(
        field.name,
        `inputs[${index}].name`,
        "invalid_inputs",
        assetId
      );
      if (inputNames.has(name)) {
        fail("invalid_inputs", "inputs", `duplicate input ${name}`, assetId);
      }
      inputNames.add(name);
      if (typeof field.required !== "boolean") {
        fail(
          "invalid_inputs",
          `inputs[${index}].required`,
          "must be a boolean",
          assetId
        );
      }
      const constraints =
        field.constraints === undefined
          ? undefined
          : requireString(
              field.constraints,
              `inputs[${index}].constraints`,
              "invalid_inputs",
              assetId
            );
      const defaultValue =
        field.defaultValue === undefined
          ? undefined
          : requireString(
              field.defaultValue,
              `inputs[${index}].defaultValue`,
              "invalid_inputs",
              assetId
            );
      return {
        name,
        type: requireString(
          field.type,
          `inputs[${index}].type`,
          "invalid_inputs",
          assetId
        ),
        required: field.required,
        ...(constraints === undefined ? {} : { constraints }),
        ...(defaultValue === undefined ? {} : { defaultValue }),
      };
    }
  );

  if (!Array.isArray(raw.effects)) {
    fail("invalid_effects", "effects", "must be an array", assetId);
  }
  const effectKeys = new Set<string>();
  const effects: BaseOperationEffectKey[] = (raw.effects as readonly unknown[]).map(
    (value, index) => {
      const field = asRecord(value, `effects[${index}]`);
      const effectKey = requireString(
        field.effectKey,
        `effects[${index}].effectKey`,
        "invalid_effects",
        assetId
      );
      if (effectKeys.has(effectKey)) {
        fail("invalid_effects", "effects", `duplicate effect ${effectKey}`, assetId);
      }
      effectKeys.add(effectKey);
      const description =
        field.description === undefined
          ? undefined
          : requireString(
              field.description,
              `effects[${index}].description`,
              "invalid_effects",
              assetId
            );
      return {
        effectKey,
        ...(description === undefined ? {} : { description }),
      };
    }
  );

  if (!Array.isArray(raw.statusSemantics)) {
    fail("invalid_status_semantics", "statusSemantics", "must be an array", assetId);
  }
  if (raw.statusSemantics.length === 0) {
    fail("invalid_status_semantics", "statusSemantics", "must not be empty", assetId);
  }
  const statuses = new Set<string>();
  const statusSemantics: BaseOperationStatusSemantic[] = (
    raw.statusSemantics as readonly unknown[]
  ).map((value, index) => {
    const field = asRecord(value, `statusSemantics[${index}]`);
    const status = requireString(
      field.status,
      `statusSemantics[${index}].status`,
      "invalid_status_semantics",
      assetId
    );
    if (!(OPERATION_STATUSES as readonly string[]).includes(status)) {
      fail(
        "invalid_status_semantics",
        `statusSemantics[${index}].status`,
        `unknown status ${status}`,
        assetId
      );
    }
    if (statuses.has(status)) {
      fail(
        "invalid_status_semantics",
        "statusSemantics",
        `duplicate status ${status}`,
        assetId
      );
    }
    statuses.add(status);
    return {
      status: status as AdapterOperationStatus,
      meaning: requireString(
        field.meaning,
        `statusSemantics[${index}].meaning`,
        "invalid_status_semantics",
        assetId
      ),
    };
  });

  const effectBudget =
    raw.effectBudget === undefined
      ? undefined
      : requireString(raw.effectBudget, "effectBudget", "invalid_effect_budget", assetId);
  const partialEvidenceSemantics =
    raw.partialEvidenceSemantics === undefined
      ? undefined
      : requireString(
          raw.partialEvidenceSemantics,
          "partialEvidenceSemantics",
          "invalid_partial_semantics",
          assetId
        );

  return {
    operationName,
    purpose,
    identity: parsedIdentity,
    gameVersion,
    inputs,
    preconditions: stringList(
      raw.preconditions,
      "preconditions",
      "invalid_preconditions",
      { allowEmpty: true },
      assetId
    ),
    effects,
    ...(effectBudget === undefined ? {} : { effectBudget }),
    authorization: stringList(
      raw.authorization,
      "authorization",
      "invalid_authorization",
      { allowEmpty: true },
      assetId
    ),
    outputs: stringList(raw.outputs, "outputs", "invalid_outputs", { allowEmpty: true }, assetId),
    evidence: stringList(
      raw.evidence,
      "evidence",
      "invalid_evidence",
      { allowEmpty: true },
      assetId
    ),
    statusSemantics,
    ...(partialEvidenceSemantics === undefined ? {} : { partialEvidenceSemantics }),
    cancellation: stringList(
      raw.cancellation,
      "cancellation",
      "invalid_cancellation",
      { allowEmpty: false },
      assetId
    ),
    recovery: stringList(
      raw.recovery,
      "recovery",
      "invalid_recovery",
      { allowEmpty: false },
      assetId
    ),
    sourceContract: requireString(
      raw.sourceContract,
      "sourceContract",
      "invalid_source_contract",
      assetId
    ),
  };
}

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function bullets(items: readonly string[]): string {
  return items.map((item) => `- ${item}`).join("\n");
}

function listOrNone(items: readonly string[], label: string): string {
  return items.length === 0
    ? `No ${label} declared by the contract.`
    : bullets(items);
}

export function operationManualCanonicalId(input: {
  readonly packageId: string;
  readonly identity: BaseImplementationIdentity;
}): string {
  // Encode identity components so distinct tuples cannot collide by
  // introducing the path separator themselves.
  return `package:${input.packageId}/manual/${encodeURIComponent(
    input.identity.registrationId
  )}/${encodeURIComponent(input.identity.implementationId)}`;
}

function sourceRevisionOf(parsed: ParsedDescriptor): string {
  // Encode each component before joining: a raw `@` in a component must not
  // make two different identities look like the same revision.
  return [
    parsed.identity.providerRegistrationRevision,
    parsed.identity.bindingKey,
    parsed.identity.implementationVersion,
    parsed.gameVersion,
  ]
    .map((value) => encodeURIComponent(value))
    .join("@");
}

/**
 * Fingerprint every descriptor field that shapes the manual. Version fields
 * alone cannot prove freshness: a catalog may edit inputs, effects or recovery
 * text without bumping its version.
 */
function descriptorFingerprint(parsed: ParsedDescriptor): string {
  // Keep this field list in sync with renderManual: a field rendered into the
  // manual but omitted here would let a version-less edit stay `current`.
  const canonical = {
    operationName: parsed.operationName,
    purpose: parsed.purpose,
    identity: {
      registrationId: parsed.identity.registrationId,
      providerRegistrationRevision: parsed.identity.providerRegistrationRevision,
      bindingKey: parsed.identity.bindingKey,
      implementationId: parsed.identity.implementationId,
      implementationVersion: parsed.identity.implementationVersion,
    },
    gameVersion: parsed.gameVersion,
    inputs: parsed.inputs.map((input) => ({
      name: input.name,
      type: input.type,
      required: input.required,
      constraints: input.constraints ?? null,
      defaultValue: input.defaultValue ?? null,
    })),
    preconditions: parsed.preconditions,
    effects: parsed.effects.map((effect) => ({
      effectKey: effect.effectKey,
      description: effect.description ?? null,
    })),
    effectBudget: parsed.effectBudget ?? null,
    authorization: parsed.authorization,
    outputs: parsed.outputs,
    evidence: parsed.evidence,
    statusSemantics: parsed.statusSemantics.map((semantic) => ({
      status: semantic.status,
      meaning: semantic.meaning,
    })),
    partialEvidenceSemantics: parsed.partialEvidenceSemantics ?? null,
    cancellation: parsed.cancellation,
    recovery: parsed.recovery,
    sourceContract: parsed.sourceContract,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function operationManualSourceRevision(
  descriptor: BaseOperationManualDescriptor
): string {
  return sourceRevisionOf(parseDescriptor(descriptor));
}

function renderManual(parsed: ParsedDescriptor, descriptorDigest: string): string {
  const identity = parsed.identity;
  const inputTable =
    parsed.inputs.length === 0
      ? "No inputs declared by the contract."
      : [
          "| Name | Type | Required | Constraints | Default |",
          "| --- | --- | --- | --- | --- |",
          ...parsed.inputs.map(
            (field) =>
              `| ${cell(field.name)} | ${cell(field.type)} | ${
                field.required ? "yes" : "no"
              } | ${cell(field.constraints ?? "none declared")} | ${cell(
                field.defaultValue ?? "none"
              )} |`
          ),
        ].join("\n");

  const effects =
    parsed.effects.length === 0
      ? "No effects declared by the contract."
      : bullets(
          parsed.effects.map(
            (effect) =>
              `\`${effect.effectKey}\`${
                effect.description === undefined ? "" : ` — ${effect.description}`
              }`
          )
        );
  const budget =
    parsed.effects.length === 0
      ? "Not applicable (no effects declared)."
      : (parsed.effectBudget ??
        "Unknown (the contract does not declare an effect budget).");

  const authorization =
    parsed.authorization.length === 0
      ? "No operation-specific authorization requirements declared by the contract."
      : bullets(parsed.authorization);

  const statusTable = [
    "| Status | Meaning |",
    "| --- | --- |",
    ...parsed.statusSemantics.map(
      (semantic) => `| ${cell(semantic.status)} | ${cell(semantic.meaning)} |`
    ),
  ].join("\n");

  return [
    `# ${parsed.operationName}`,
    "",
    "## Identity",
    `- implementationId: ${identity.implementationId}`,
    `- implementationVersion: ${identity.implementationVersion}`,
    `- providerRegistrationRevision: ${identity.providerRegistrationRevision}`,
    `- registrationId: ${identity.registrationId}`,
    `- bindingKey: ${identity.bindingKey}`,
    `- descriptorDigest: ${descriptorDigest}`,
    `- game: minecraft`,
    `- gameVersion: ${parsed.gameVersion}`,
    "",
    "## Purpose",
    parsed.purpose,
    "",
    "## Inputs",
    inputTable,
    "",
    "## Preconditions",
    listOrNone(parsed.preconditions, "preconditions"),
    "",
    "## Authorization and Effects",
    authorization,
    "- Authorization is checked by the trusted L4 grant authority before dispatch; this manual does not grant permission.",
    "",
    "Effects:",
    effects,
    "",
    `Effect budget: ${budget}`,
    "",
    "## Outputs and Evidence",
    "Outputs:",
    listOrNone(parsed.outputs, "outputs"),
    "",
    "Evidence:",
    listOrNone(parsed.evidence, "evidence"),
    "",
    "## Status Semantics",
    statusTable,
    "",
    `Partial evidence: ${
      parsed.partialEvidenceSemantics ??
      "unknown (not declared by the contract); unconfirmed evidence stays unknown."
    }`,
    "",
    "## Cancellation and Recovery",
    "Cancellation:",
    bullets(parsed.cancellation),
    "",
    "Recovery:",
    bullets(parsed.recovery),
    "",
    "## Source Contract",
    `- source: ${parsed.sourceContract}`,
    `- implementationId: ${identity.implementationId}`,
    `- implementationVersion: ${identity.implementationVersion}`,
    `- providerRegistrationRevision: ${identity.providerRegistrationRevision}`,
    `- gameVersion: ${parsed.gameVersion}`,
    "",
  ].join("\n");
}

/**
 * Generates one manual from a trusted descriptor. The output is a pure
 * function of the descriptor and the package id; the generator does not add
 * timestamps or model-authored text.
 */
export function generateOperationManual(input: {
  readonly packageId: string;
  readonly assetId: string;
  readonly domainId: string;
  readonly authority: KnowledgeSourceAuthority;
  readonly verification?: KnowledgeVerification;
  readonly descriptor: BaseOperationManualDescriptor;
}): GeneratedOperationManual {
  const packageId = requireString(
    input.packageId,
    "packageId",
    "invalid_package_id"
  );
  const assetId = requireString(input.assetId, "assetId", "invalid_asset_id");
  const domainId = requireString(input.domainId, "domainId", "invalid_domain_id");
  if (!isOneOf(input.authority, AUTHORITIES)) {
    fail("invalid_authority", "authority", "must be official, community or unknown");
  }
  if (
    input.verification !== undefined &&
    !isOneOf(input.verification, VERIFICATIONS)
  ) {
    fail(
      "invalid_verification",
      "verification",
      "must be verified, unverified or disputed"
    );
  }
  const parsed = parseDescriptor(input.descriptor, assetId);
  const canonicalId = operationManualCanonicalId({
    packageId,
    identity: parsed.identity,
  });
  const sourceRevision = sourceRevisionOf(parsed);
  const descriptorDigest = descriptorFingerprint(parsed);
  const markdown = renderManual(parsed, descriptorDigest);
  return {
    assetId,
    domainId,
    title: parsed.operationName,
    canonicalId,
    sourceRevision,
    descriptorDigest,
    markdown,
    declaration: {
      assetId,
      domainId,
      mediaType: "text/markdown",
      title: parsed.operationName,
      canonicalId,
      sourceRevision,
      authority: input.authority,
      ...(input.verification === undefined
        ? {}
        : { verification: input.verification }),
      // Applicability comes from the contract's game version, so L5 version
      // filtering applies to manuals exactly as it does to encyclopedia
      // assets.
      applicability: {
        gameVersion: parsed.gameVersion,
        edition: "java",
      },
    },
  };
}

/**
 * Builds manuals only for available trusted descriptors and records every
 * unavailable operation explicitly. The trusted catalog supplies asset and
 * domain identity; it is never derived from operation names.
 */
export function planOperationManuals(
  input: OperationManualPlanInput
): OperationManualPlan {
  const packageId = requireString(
    input.packageId,
    "packageId",
    "invalid_package_id"
  );
  if (!Array.isArray(input.entries)) {
    fail("invalid_entries", "entries", "must be an array");
  }
  const assetIds = new Set<string>();
  const canonicalIds = new Set<string>();
  const operationNames = new Set<string>();
  const manuals: GeneratedOperationManual[] = [];
  const deferred: DeferredOperationManual[] = [];

  for (const value of input.entries) {
    const entry = asRecord(value, "entry");
    if (entry.status === "deferred") {
      const operationName = requireString(
        entry.operationName,
        "operationName",
        "invalid_operation_name"
      );
      const reason = requireString(entry.reason, "reason", "invalid_deferred_reason");
      if (reason !== BLOCKED_BY_B12_CONTRACT) {
        fail(
          "invalid_deferred_reason",
          "reason",
          `must be ${BLOCKED_BY_B12_CONTRACT}`
        );
      }
      if (operationNames.has(operationName)) {
        fail("duplicate_operation", "operationName", `duplicate ${operationName}`);
      }
      operationNames.add(operationName);
      deferred.push({ operationName, reason: BLOCKED_BY_B12_CONTRACT });
      continue;
    }
    if (entry.status !== "available") {
      fail("invalid_entry_status", "status", "must be available or deferred");
    }
    const assetId = requireString(entry.assetId, "assetId", "invalid_asset_id");
    if (assetIds.has(assetId)) {
      fail("duplicate_asset", "assetId", `duplicate ${assetId}`);
    }
    const domainId = requireString(entry.domainId, "domainId", "invalid_domain_id");
    const manual = generateOperationManual({
      packageId,
      assetId,
      domainId,
      authority: entry.authority as KnowledgeSourceAuthority,
      ...(entry.verification === undefined
        ? {}
        : { verification: entry.verification as KnowledgeVerification }),
      descriptor: entry.descriptor as BaseOperationManualDescriptor,
    });
    if (canonicalIds.has(manual.canonicalId)) {
      fail(
        "duplicate_canonical_id",
        "canonicalId",
        `duplicate ${manual.canonicalId}`,
        assetId
      );
    }
    if (operationNames.has(manual.title)) {
      fail(
        "duplicate_operation",
        "operationName",
        `duplicate ${manual.title}`,
        assetId
      );
    }
    assetIds.add(assetId);
    canonicalIds.add(manual.canonicalId);
    operationNames.add(manual.title);
    manuals.push(manual);
  }

  return { manuals, deferred };
}

/**
 * A manual is current only while the same implementation, registration
 * revision and game version are in force. Any change requires regeneration.
 */
export function operationManualFreshness(
  manual: GeneratedOperationManual,
  descriptor: BaseOperationManualDescriptor
): "current" | "stale" {
  const parsed = parseDescriptor(descriptor);
  return manual.sourceRevision === sourceRevisionOf(parsed) &&
    manual.descriptorDigest === descriptorFingerprint(parsed)
    ? "current"
    : "stale";
}
