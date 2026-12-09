/**
 * Package Base Skill declarations -> L6 definition input + implementation
 * binding.
 *
 * A declaration file is the authority for the Skill definition and binding.
 * This module only validates its closed shape and maps it; it never assigns a
 * SkillRef, contentHash, registrationId or provider registration revision.
 * Those identities remain L6/loader-owned.
 */

import type { GameVersionRequirement } from "@ludensagent/capabilities/contracts";
import type {
  BaseSkillDefinitionInput,
  ContractRef,
} from "@ludensagent/capabilities/registry";
import type { ImplementationBinding } from "@ludensagent/capabilities/registry/types";

import {
  assertKnownKeys,
  assertNoForbiddenFields,
  fail,
  readExactVersion,
  readNonEmptyString,
  readPackageIdentifier,
  recordAt,
} from "./validation.ts";

const DEFINITION_KEYS = [
  "kind",
  "namespace",
  "skillId",
  "version",
  "gameVersionRequirement",
  "description",
  "inputContract",
  "outputContract",
  "dependencyRefs",
  "execution",
  "lineage",
] as const;
const IMPLEMENTATION_KEYS = [
  "bindingKey",
  "implementationId",
  "implementationVersion",
] as const;

export interface ParsedMinecraftBaseDeclaration {
  readonly definition: BaseSkillDefinitionInput;
  readonly implementation: ImplementationBinding;
}

export interface MinecraftBaseDeclarationContext {
  readonly skillNamespace: string;
  readonly supportedVersions: GameVersionRequirement;
  /** Contract refs accepted by the trusted package preflight. */
  readonly contracts: readonly ContractRef[];
}

export interface MinecraftBaseManifestBaseSkillEntry {
  readonly path: string;
  readonly skillId: string;
  readonly version: string;
  readonly bindingKey: string;
  readonly implementationId: string;
  readonly implementationVersion: string;
}

/** The manifest slice the Base consistency check reads. */
export interface MinecraftBaseManifestView {
  readonly assets: {
    readonly contracts: readonly (ContractRef & { readonly path: string })[];
    readonly skills: {
      readonly base: readonly MinecraftBaseManifestBaseSkillEntry[];
      readonly derived: readonly unknown[];
    };
  };
}

function readManifestView(value: unknown): MinecraftBaseManifestView {
  const manifest = recordAt(value, "manifest", "invalid_declaration");
  const assets = recordAt(
    manifest.assets,
    "manifest.assets",
    "invalid_declaration"
  );
  if (!Array.isArray(assets.contracts)) {
    fail("invalid_declaration", "manifest.assets.contracts", "must be an array");
  }
  const contracts = assets.contracts.map((entry, index) => {
    const field = `manifest.assets.contracts[${index}]`;
    const raw = recordAt(entry, field, "invalid_declaration");
    return {
      id: readNonEmptyString(raw.id, `${field}.id`, "invalid_contract_ref"),
      version: readExactVersion(
        raw.version,
        `${field}.version`,
        "invalid_contract_ref"
      ),
      path: readNonEmptyString(raw.path, `${field}.path`, "invalid_declaration"),
    };
  });
  const skills = recordAt(
    assets.skills,
    "manifest.assets.skills",
    "invalid_declaration"
  );
  if (!Array.isArray(skills.base)) {
    fail("invalid_declaration", "manifest.assets.skills.base", "must be an array");
  }
  if (!Array.isArray(skills.derived)) {
    fail(
      "invalid_declaration",
      "manifest.assets.skills.derived",
      "must be an array"
    );
  }
  const base = skills.base.map((entry, index) => {
    const field = `manifest.assets.skills.base[${index}]`;
    const raw = recordAt(entry, field, "invalid_declaration");
    return {
      path: readNonEmptyString(raw.path, `${field}.path`, "invalid_declaration"),
      skillId: readNonEmptyString(raw.skillId, `${field}.skillId`, "invalid_skill_id"),
      version: readExactVersion(raw.version, `${field}.version`, "invalid_version"),
      bindingKey: readNonEmptyString(
        raw.bindingKey,
        `${field}.bindingKey`,
        "invalid_implementation"
      ),
      implementationId: readNonEmptyString(
        raw.implementationId,
        `${field}.implementationId`,
        "invalid_implementation"
      ),
      implementationVersion: readExactVersion(
        raw.implementationVersion,
        `${field}.implementationVersion`,
        "invalid_version"
      ),
    };
  });
  return {
    assets: {
      contracts,
      skills: { base, derived: skills.derived },
    },
  };
}

export interface MinecraftBaseDeclarationAsset {
  readonly path: string;
  readonly declaration: ParsedMinecraftBaseDeclaration;
}

export function minecraftBaseContractKey(ref: ContractRef): string {
  return `${ref.id}@${ref.version}`;
}

function readContractRef(
  value: unknown,
  field: string
): ContractRef {
  const raw = recordAt(value, field, "invalid_contract_ref");
  assertKnownKeys(raw, ["id", "version"], field, "invalid_contract_ref");
  return Object.freeze({
    id: readNonEmptyString(raw.id, `${field}.id`, "invalid_contract_ref"),
    version: readExactVersion(
      raw.version,
      `${field}.version`,
      "invalid_contract_ref"
    ),
  });
}

function readGameVersionRequirement(
  value: unknown,
  field: string
): GameVersionRequirement {
  const raw = recordAt(value, field, "invalid_game_version");
  if (raw.type === "exact") {
    assertKnownKeys(raw, ["type", "scheme", "value"], field, "invalid_game_version");
    return Object.freeze({
      type: "exact",
      scheme: readNonEmptyString(raw.scheme, `${field}.scheme`, "invalid_game_version"),
      value: readNonEmptyString(raw.value, `${field}.value`, "invalid_game_version"),
    });
  }
  if (raw.type === "one_of") {
    assertKnownKeys(raw, ["type", "scheme", "values"], field, "invalid_game_version");
    const values = raw.values;
    if (!Array.isArray(values) || values.length === 0) {
      fail("invalid_game_version", `${field}.values`, "must be a non-empty array");
    }
    const parsed = values.map((entry, index) =>
      readNonEmptyString(entry, `${field}.values[${index}]`, "invalid_game_version")
    );
    if (new Set(parsed).size !== parsed.length) {
      fail("invalid_game_version", `${field}.values`, "must not repeat values");
    }
    return Object.freeze({
      type: "one_of",
      scheme: readNonEmptyString(raw.scheme, `${field}.scheme`, "invalid_game_version"),
      values: Object.freeze(parsed),
    });
  }
  fail("invalid_game_version", `${field}.type`, "must be exact or one_of");
}

function assertRequirementIncluded(
  requirement: GameVersionRequirement,
  supported: GameVersionRequirement
): void {
  if (requirement.scheme !== supported.scheme) {
    fail(
      "game_version_incompatible",
      "gameVersionRequirement.scheme",
      `scheme ${requirement.scheme} is not compatible with ${supported.scheme}`
    );
  }
  if (supported.type === "exact") {
    const values =
      requirement.type === "exact" ? [requirement.value] : requirement.values;
    if (values.some((value) => value !== supported.value)) {
      fail(
        "game_version_incompatible",
        "gameVersionRequirement",
        `is not contained by the package version ${supported.value}`
      );
    }
    return;
  }
  const allowed = new Set(supported.values);
  const values =
    requirement.type === "exact" ? [requirement.value] : requirement.values;
  if (values.some((value) => !allowed.has(value))) {
    fail(
      "game_version_incompatible",
      "gameVersionRequirement",
      "is not contained by game.supportedVersions"
    );
  }
}

/**
 * Parses one declaration. Unknown fields, loader-owned identity, a foreign
 * namespace and an unsupported game version all fail closed.
 */
export function parseMinecraftBaseDeclaration(
  value: unknown,
  context: MinecraftBaseDeclarationContext
): ParsedMinecraftBaseDeclaration {
  // `dependencyRefs` legitimately carries SkillRef contentHash values. v1
  // requires it to be empty; the explicit emptiness check below owns it.
  assertNoForbiddenFields(
    value,
    "declaration",
    new Set(),
    new Set(["dependencyRefs"])
  );
  const root = recordAt(value, "declaration");
  assertKnownKeys(root, ["definition", "implementation"], "declaration");
  const rawDefinition = recordAt(root.definition, "definition", "invalid_definition");
  const rawImplementation = recordAt(
    root.implementation,
    "implementation",
    "invalid_implementation"
  );
  assertKnownKeys(rawDefinition, DEFINITION_KEYS, "definition", "invalid_definition");
  assertKnownKeys(
    rawImplementation,
    IMPLEMENTATION_KEYS,
    "implementation",
    "invalid_implementation"
  );

  if (rawDefinition.kind !== "base") {
    fail("invalid_definition", "definition.kind", "must be base");
  }
  const namespace = readPackageIdentifier(
    rawDefinition.namespace,
    "definition.namespace",
    "invalid_namespace"
  );
  const expectedNamespace = readPackageIdentifier(
    context.skillNamespace,
    "context.skillNamespace",
    "invalid_namespace"
  );
  if (namespace !== expectedNamespace) {
    fail(
      "namespace_mismatch",
      "definition.namespace",
      `must equal ${expectedNamespace}`
    );
  }
  const skillId = readPackageIdentifier(
    rawDefinition.skillId,
    "definition.skillId",
    "invalid_skill_id"
  );
  const version = readExactVersion(
    rawDefinition.version,
    "definition.version",
    "invalid_version"
  );
  const description = readNonEmptyString(
    rawDefinition.description,
    "definition.description",
    "invalid_description"
  );
  const gameVersionRequirement = readGameVersionRequirement(
    rawDefinition.gameVersionRequirement,
    "definition.gameVersionRequirement"
  );
  assertRequirementIncluded(gameVersionRequirement, context.supportedVersions);

  const inputContract = readContractRef(
    rawDefinition.inputContract,
    "definition.inputContract"
  );
  const outputContract = readContractRef(
    rawDefinition.outputContract,
    "definition.outputContract"
  );
  if (inputContract.id === outputContract.id) {
    fail(
      "invalid_contract_ref",
      "definition.outputContract.id",
      "must be distinct from inputContract.id"
    );
  }
  const knownContracts = new Set(
    context.contracts.map(minecraftBaseContractKey)
  );
  for (const [field, ref] of [
    ["definition.inputContract", inputContract],
    ["definition.outputContract", outputContract],
  ] as const) {
    if (!knownContracts.has(minecraftBaseContractKey(ref))) {
      fail("missing_contract", field, `contract ${minecraftBaseContractKey(ref)} is not declared`);
    }
  }

  const rawExecution = recordAt(
    rawDefinition.execution,
    "definition.execution",
    "invalid_execution"
  );
  assertKnownKeys(rawExecution, ["type", "contract"], "definition.execution", "invalid_execution");
  if (rawExecution.type !== "base") {
    fail("invalid_execution", "definition.execution.type", "must be base");
  }
  const executionContract = readContractRef(
    rawExecution.contract,
    "definition.execution.contract"
  );

  const dependencyRefs = rawDefinition.dependencyRefs;
  if (!Array.isArray(dependencyRefs) || dependencyRefs.length > 0) {
    fail(
      "invalid_dependency_refs",
      "definition.dependencyRefs",
      "v1 Base Skills must declare an empty dependencyRefs array"
    );
  }
  if (rawDefinition.lineage !== null && rawDefinition.lineage !== undefined) {
    fail("invalid_lineage", "definition.lineage", "a Base declaration must use null");
  }

  const bindingKey = readNonEmptyString(
    rawImplementation.bindingKey,
    "implementation.bindingKey",
    "invalid_implementation"
  );
  const implementationId = readNonEmptyString(
    rawImplementation.implementationId,
    "implementation.implementationId",
    "invalid_implementation"
  );
  const implementationVersion = readExactVersion(
    rawImplementation.implementationVersion,
    "implementation.implementationVersion",
    "invalid_version"
  );

  return Object.freeze({
    definition: Object.freeze({
      kind: "base" as const,
      namespace,
      skillId,
      version,
      gameVersionRequirement,
      description,
      inputContract,
      outputContract,
      dependencyRefs: Object.freeze([]),
      execution: Object.freeze({
        type: "base" as const,
        contract: executionContract,
      }),
      lineage: null,
    }),
    implementation: Object.freeze({
      bindingKey,
      implementationId,
      implementationVersion,
    }),
  });
}

function sameImplementation(
  entry: MinecraftBaseManifestBaseSkillEntry,
  declaration: ParsedMinecraftBaseDeclaration
): boolean {
  return (
    entry.skillId === declaration.definition.skillId &&
    entry.version === declaration.definition.version &&
    entry.bindingKey === declaration.implementation.bindingKey &&
    entry.implementationId === declaration.implementation.implementationId &&
    entry.implementationVersion === declaration.implementation.implementationVersion
  );
}

/**
 * Checks the manifest summary against the authoritative declaration files.
 * The composition runs this after its generic package preflight; it is not a
 * second loader and does not read files.
 */
export function assertMinecraftBaseManifestConsistency(
  manifest: MinecraftBaseManifestView,
  assets: readonly MinecraftBaseDeclarationAsset[]
): void {
  const view = readManifestView(manifest);
  if (view.assets.skills.derived.length > 0) {
    fail(
      "invalid_declaration",
      "assets.skills.derived",
      "Derived assets are deferred and must stay empty"
    );
  }
  const contractRefs = new Set(
    view.assets.contracts.map((entry) => minecraftBaseContractKey(entry))
  );
  const entriesByPath = new Map<string, MinecraftBaseManifestBaseSkillEntry>();
  for (const entry of view.assets.skills.base) {
    if (entriesByPath.has(entry.path)) {
      fail("invalid_declaration", "assets.skills.base", `duplicate path ${entry.path}`);
    }
    entriesByPath.set(entry.path, entry);
  }
  const seen = new Set<string>();
  for (const asset of assets) {
    if (seen.has(asset.path)) {
      fail("invalid_declaration", "assets.skills.base", `duplicate asset ${asset.path}`);
    }
    seen.add(asset.path);
    const entry = entriesByPath.get(asset.path);
    if (entry === undefined) {
      fail(
        "invalid_declaration",
        "assets.skills.base",
        `declaration ${asset.path} has no manifest entry`
      );
    }
    if (!sameImplementation(entry, asset.declaration)) {
      fail(
        "invalid_declaration",
        `assets.skills.base[${asset.path}]`,
        "manifest summary does not match the authoritative declaration"
      );
    }
    for (const ref of [
      asset.declaration.definition.inputContract,
      asset.declaration.definition.outputContract,
    ]) {
      if (!contractRefs.has(minecraftBaseContractKey(ref))) {
        fail(
          "missing_contract",
          `assets.contracts`,
          `${minecraftBaseContractKey(ref)} is not declared by the manifest`
        );
      }
    }
  }
  for (const path of entriesByPath.keys()) {
    if (!seen.has(path)) {
      fail(
        "invalid_declaration",
        "assets.skills.base",
        `manifest entry ${path} has no declaration`
      );
    }
  }
}
