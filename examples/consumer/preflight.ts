/**
 * Consumer-side static preflight for a Ludens game integration package.
 *
 * This sample is owned by the trusted consuming application, not by the
 * adapter runtime. It reads declarations and files, verifies identity, the
 * builtin allowlist, dependencies, paths, integrity, contracts, knowledge
 * references and Base declarations, then returns a deterministic, data-only
 * install plan or structured diagnostics.
 *
 * It never connects to Minecraft, imports the runtime module, downloads
 * dependencies, writes L5/L6 stores, grants permissions, or executes a Skill.
 */

import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import type { AnySchema, ErrorObject, ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import formatsPlugin from "ajv-formats";

const JSON_SCHEMA_2020_12 = "https://json-schema.org/draft/2020-12/schema";
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const EXPECTED_GAME_SCHEME = "minecraft-java";

export interface DependencyRequirement {
  readonly packageId: string;
  readonly version:
    | { readonly type: "exact"; readonly value: string }
    | { readonly type: "one_of"; readonly values: readonly string[] };
}

export interface InstalledPackage {
  readonly packageId: string;
  readonly version: string;
  readonly dependencies?: readonly DependencyRequirement[];
}

export type ContractKind = "contract" | "observation" | "event";

export interface InstalledContractDefinition {
  readonly kind: ContractKind;
  readonly id: string;
  readonly version: string;
  readonly definition: unknown;
  readonly source: string;
}

export interface TrustedBuiltin {
  readonly moduleId: string;
  readonly packageId: string;
  readonly packageVersion: string;
  readonly adapterId: string;
  readonly runtimeVersion: string;
  /** Approved digest, `sha256:<64 lowercase hex>`. */
  readonly artifactSha256: string;
}

export interface CoreViewIdentity {
  readonly adapterId: string;
  readonly gameId: string;
  readonly extensionVersion: string;
  readonly capabilities?: readonly string[];
  readonly eventTypes?: readonly string[];
}

export type DiagnosticCode =
  | "manifest_unreadable"
  | "manifest_schema_unreadable"
  | "manifest_schema_invalid"
  | "preflight_internal_error"
  | "identity_conflict"
  | "unsupported_version_scheme"
  | "builtin_not_allowed"
  | "builtin_binding_mismatch"
  | "builtin_allowlist_conflict"
  | "artifact_missing"
  | "artifact_outside_root"
  | "artifact_digest_mismatch"
  | "dependency_missing"
  | "dependency_version_mismatch"
  | "dependency_snapshot_ambiguous"
  | "dependency_cycle"
  | "asset_path_invalid"
  | "asset_missing"
  | "asset_outside_root"
  | "integrity_missing"
  | "integrity_duplicate"
  | "integrity_bytes_mismatch"
  | "integrity_digest_mismatch"
  | "manifest_self_hash"
  | "contract_unreadable"
  | "contract_definition_invalid"
  | "contract_ref_mismatch"
  | "contract_conflict"
  | "contract_duplicate"
  | "knowledge_domain_missing"
  | "knowledge_domain_duplicate"
  | "knowledge_identity_duplicate"
  | "knowledge_canonical_id_invalid"
  | "knowledge_canonical_id_conflict"
  | "knowledge_applicability_invalid"
  | "base_declaration_invalid"
  | "base_namespace_mismatch"
  | "base_game_version_incompatible"
  | "base_contract_missing"
  | "base_manifest_mismatch"
  | "derived_deferred"
  | "observation_schema_invalid"
  | "event_schema_invalid";

export interface Diagnostic {
  readonly code: DiagnosticCode;
  readonly message: string;
  readonly path?: string;
  readonly source?: string;
}

export interface PreflightInput {
  /** Absolute path to the selected package asset root. */
  readonly assetRoot: string;
  /**
   * Manifest path relative to `assetRoot`. Defaults to `ludens.game.json`;
   * point `assetRoot` at the package's `assets/` directory.
   */
  readonly manifestPath?: string;
  /** Path to the frozen `ludens-game-manifest.schema.json`. */
  readonly manifestSchemaPath: string;
  /** Core view identity supplied by the composition layer. */
  readonly coreView: CoreViewIdentity;
  /** Trusted deployment allowlist. The package cannot add itself here. */
  readonly allowedBuiltins: readonly TrustedBuiltin[];
  /** Package-relative or absolute path to the actual runtime artifact. */
  readonly runtimeArtifactPath: string;
  /** Read-only snapshot of already installed packages. */
  readonly installedPackages?: readonly InstalledPackage[];
  /** Read-only snapshot of already installed contract definitions. */
  readonly installedContracts?: readonly InstalledContractDefinition[];
}

export interface PlannedAsset {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface PlannedDependency {
  readonly packageId: string;
  readonly version: string;
}

export interface PlannedContract {
  readonly kind: ContractKind;
  readonly id: string;
  readonly version: string;
  readonly source: string;
  /** Package-local digest for deterministic plan display; not an L6 contentHash. */
  readonly comparisonDigest: string;
}

export interface PlannedKnowledge {
  readonly assetId: string;
  readonly domainId: string;
  readonly path: string;
  readonly sha256: string;
}

export interface PlannedBaseSkill {
  readonly path: string;
  readonly skillId: string;
  readonly version: string;
  readonly bindingKey: string;
  readonly implementationId: string;
  readonly implementationVersion: string;
  readonly inputContract: { readonly id: string; readonly version: string };
  readonly outputContract: { readonly id: string; readonly version: string };
  readonly executionContract: { readonly id: string; readonly version: string };
}

export interface PlanStep {
  readonly kind: "dependency" | "knowledgeDomain" | "knowledge" | "contract" | "baseSkill" | "observationContract" | "eventContract";
  readonly id: string;
  readonly version?: string;
  readonly source: string;
}

export interface InstallPlanStage {
  readonly layer: "l5.2" | "l6" | "composition";
  readonly action: string;
  readonly batch: string;
  readonly itemCount: number;
}

export interface InstallPlan {
  readonly package: {
    readonly packageId: string;
    readonly packageVersion: string;
    readonly gameId: string;
    readonly gameVersionRequirement: unknown;
    readonly adapterId: string;
    readonly runtimeVersion: string;
    readonly moduleId: string;
    readonly artifactSha256: string;
  };
  readonly dependencies: readonly PlannedDependency[];
  readonly contracts: readonly PlannedContract[];
  readonly knowledgeDomains: readonly unknown[];
  readonly knowledge: readonly PlannedKnowledge[];
  readonly skills: {
    readonly base: readonly PlannedBaseSkill[];
    readonly derived: readonly unknown[];
  };
  readonly observationContracts: readonly PlannedContract[];
  readonly eventContracts: readonly PlannedContract[];
  readonly assets: readonly PlannedAsset[];
  readonly steps: readonly PlanStep[];
  readonly stages: readonly InstallPlanStage[];
}

export type PreflightResult =
  | { readonly ok: true; readonly plan: InstallPlan; readonly diagnostics: readonly [] }
  | { readonly ok: false; readonly plan: null; readonly diagnostics: readonly Diagnostic[] };

interface ContractRef {
  readonly id: string;
  readonly version: string;
}

interface ManifestContractAsset {
  readonly id: string;
  readonly version: string;
  readonly path: string;
}

interface ManifestBaseAsset extends ManifestContractAsset {
  readonly skillId: string;
  readonly bindingKey: string;
  readonly implementationId: string;
  readonly implementationVersion: string;
}

interface ManifestDerivedAsset {
  readonly path: string;
  readonly skillId: string;
  readonly version: string;
}

interface ManifestKnowledge {
  readonly assetId: string;
  readonly domainId: string;
  readonly path: string;
  readonly mediaType: string;
  readonly canonicalId?: string;
  readonly applicability?: { readonly gameVersion?: string };
}

interface ManifestKnowledgeDomain {
  readonly domainId: string;
}

interface PackageManifest {
  readonly packageId: string;
  readonly packageVersion: string;
  readonly game: {
    readonly gameId: string;
    readonly supportedVersions: {
      readonly type: "exact" | "one_of";
      readonly scheme: string;
      readonly value?: string;
      readonly values?: readonly string[];
    };
  };
  readonly skillNamespace: string;
  readonly adapter: {
    readonly adapterId: string;
    readonly runtimeVersion: string;
    readonly runtime: { readonly moduleId: string };
  };
  readonly dependencies?: readonly DependencyRequirement[];
  readonly assets: {
    readonly knowledgeDomains: readonly ManifestKnowledgeDomain[];
    readonly knowledge: readonly ManifestKnowledge[];
    readonly contracts: readonly ManifestContractAsset[];
    readonly skills: {
      readonly base: readonly ManifestBaseAsset[];
      readonly derived: readonly ManifestDerivedAsset[];
    };
    readonly observationContracts: readonly ManifestContractAsset[];
    readonly eventContracts: readonly ManifestContractAsset[];
  };
  readonly integrity: {
    readonly files: readonly {
      readonly path: string;
      readonly sha256: string;
      readonly bytes: number;
    }[];
  };
}

interface ReferencedAsset {
  readonly path: string;
  readonly role: string;
  readonly source: string;
}

interface IntegrityRecord {
  readonly sha256: string;
  readonly bytes: number;
  readonly asset: ReferencedAsset;
}

interface LoadedFile {
  readonly bytes: Buffer;
  readonly sha256: string;
}

const contractKey = (id: string, version: string): string => `${id}@${version}`;

const sha256Of = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function normalizeDigest(value: string): string {
  const trimmed = value.trim().toLowerCase();
  return trimmed.startsWith("sha256:") ? trimmed : `sha256:${trimmed}`;
}

/**
 * Deterministic projection used only to compare two parsed definitions.
 * This is not L6 `canonicalizeJson` and must never be used as an L6 content
 * hash, registration revision, or other L6 identity. The plan's
 * `comparisonDigest` is a package-local comparison value only.
 */
function comparisonProjection(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(comparisonProjection);
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) result[key] = comparisonProjection(value[key]);
  return result;
}

function comparisonJson(value: unknown): string {
  return JSON.stringify(comparisonProjection(value));
}

function deepEqual(left: unknown, right: unknown): boolean {
  return comparisonJson(left) === comparisonJson(right);
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function supportedValues(supported: PackageManifest["game"]["supportedVersions"]): readonly string[] {
  return supported.type === "exact" ? (supported.value ? [supported.value] : []) : (supported.values ?? []);
}

function requirementIncluded(
  requirement: { readonly type: "exact" | "one_of"; readonly scheme: string; readonly value?: string; readonly values?: readonly string[] },
  supported: PackageManifest["game"]["supportedVersions"]
): boolean {
  if (requirement.scheme !== supported.scheme) return false;
  const allowed = new Set(supportedValues(supported));
  if (requirement.type === "exact") {
    return requirement.value !== undefined && allowed.has(requirement.value);
  }
  const values = requirement.values ?? [];
  return values.length > 0 && values.every((value) => allowed.has(value));
}

function readContractRef(value: unknown): ContractRef | null {
  if (!isRecord(value) || !isNonEmptyString(value.id) || !isNonEmptyString(value.version)) return null;
  if (Object.keys(value).some((key) => key !== "id" && key !== "version")) return null;
  return { id: value.id, version: value.version };
}

function readRequirement(value: unknown): { type: "exact" | "one_of"; scheme: string; value?: string; values?: readonly string[] } | null {
  if (!isRecord(value) || !isNonEmptyString(value.scheme)) return null;
  if (value.type === "exact" && isNonEmptyString(value.value)) {
    return { type: "exact", scheme: value.scheme, value: value.value };
  }
  if (value.type === "one_of" && Array.isArray(value.values) && value.values.every(isNonEmptyString)) {
    return { type: "one_of", scheme: value.scheme, values: value.values };
  }
  return null;
}

function validateSkillDataSchema(
  value: unknown,
  path: string,
  depth: number,
  diagnostics: Diagnostic[]
): boolean {
  if (depth > 16) {
    diagnostics.push({ code: "contract_definition_invalid", message: "contract schema exceeds maximum depth 16", path });
    return false;
  }
  if (!isRecord(value)) {
    diagnostics.push({ code: "contract_definition_invalid", message: "schema node must be an object", path });
    return false;
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    if (DANGEROUS_KEYS.has(key)) {
      diagnostics.push({ code: "contract_definition_invalid", message: `unsafe key ${key}`, path: `${path}.${key}` });
      return false;
    }
  }
  const type = value.type;
  if (type === "string" || type === "number" || type === "boolean" || type === "null") {
    const allowed = new Set([
      "type",
      "enum",
      "integer",
      "minimum",
      "maximum",
      "unit",
      "description",
    ]);
    for (const key of keys) {
      if (!allowed.has(key)) {
        diagnostics.push({ code: "contract_definition_invalid", message: `unsupported scalar schema key ${key}`, path: `${path}.${key}` });
        return false;
      }
    }
    if ("description" in value && (!isNonEmptyString(value.description) || value.description.length > 200)) {
      diagnostics.push({ code: "contract_definition_invalid", message: "description must be a bounded non-empty string", path: `${path}.description` });
      return false;
    }
    if ("enum" in value) {
      if (!Array.isArray(value.enum) || value.enum.length === 0 || value.enum.length > 64) {
        diagnostics.push({ code: "contract_definition_invalid", message: "enum must be a non-empty array of at most 64 values", path: `${path}.enum` });
        return false;
      }
      const matchesType = (candidate: unknown): boolean =>
        type === "string"
          ? typeof candidate === "string"
          : type === "number"
            ? typeof candidate === "number" && Number.isFinite(candidate)
            : type === "boolean"
              ? typeof candidate === "boolean"
              : candidate === null;
      const seen = new Set<string>();
      for (const [index, candidate] of value.enum.entries()) {
        if (!matchesType(candidate)) {
          diagnostics.push({ code: "contract_definition_invalid", message: `enum value must match type ${type}`, path: `${path}.enum[${index}]` });
          return false;
        }
        const key = `${typeof candidate}:${String(candidate)}`;
        if (seen.has(key)) {
          diagnostics.push({ code: "contract_definition_invalid", message: "enum values must be unique", path: `${path}.enum[${index}]` });
          return false;
        }
        seen.add(key);
      }
    }
    if (type !== "number") {
      if ("integer" in value || "minimum" in value || "maximum" in value || "unit" in value) {
        diagnostics.push({ code: "contract_definition_invalid", message: "integer, minimum, maximum and unit require a number field", path });
        return false;
      }
      return true;
    }
    if ("integer" in value && typeof value.integer !== "boolean") {
      diagnostics.push({ code: "contract_definition_invalid", message: "integer must be a boolean", path: `${path}.integer` });
      return false;
    }
    for (const key of ["minimum", "maximum"] as const) {
      if (key in value && (typeof value[key] !== "number" || !Number.isFinite(value[key] as number))) {
        diagnostics.push({ code: "contract_definition_invalid", message: `${key} must be a finite number`, path: `${path}.${key}` });
        return false;
      }
    }
    if (
      typeof value.minimum === "number" &&
      typeof value.maximum === "number" &&
      value.minimum > value.maximum
    ) {
      diagnostics.push({ code: "contract_definition_invalid", message: "minimum must not exceed maximum", path: `${path}.minimum` });
      return false;
    }
    if ("unit" in value && (!isNonEmptyString(value.unit) || value.unit.length > 64)) {
      diagnostics.push({ code: "contract_definition_invalid", message: "unit must be a bounded non-empty string", path: `${path}.unit` });
      return false;
    }
    return true;
  }
  if (type === "array") {
    const allowed = new Set(["type", "items", "maxItems", "description"]);
    for (const key of keys) {
      if (!allowed.has(key)) {
        diagnostics.push({ code: "contract_definition_invalid", message: `unsupported array schema key ${key}`, path: `${path}.${key}` });
        return false;
      }
    }
    if (!("items" in value)) {
      diagnostics.push({ code: "contract_definition_invalid", message: "array schema requires items", path });
      return false;
    }
    if ("maxItems" in value && (!Number.isInteger(value.maxItems) || (value.maxItems as number) < 1)) {
      diagnostics.push({ code: "contract_definition_invalid", message: "maxItems must be a positive integer", path });
      return false;
    }
    if ("description" in value && (!isNonEmptyString(value.description) || value.description.length > 200)) {
      diagnostics.push({ code: "contract_definition_invalid", message: "description must be a bounded non-empty string", path: `${path}.description` });
      return false;
    }
    return validateSkillDataSchema(value.items, `${path}.items`, depth + 1, diagnostics);
  }
  if (type === "object") {
    const allowed = new Set(["type", "fields", "optional", "additional", "description"]);
    for (const key of keys) {
      if (!allowed.has(key)) {
        diagnostics.push({ code: "contract_definition_invalid", message: `unsupported object schema key ${key}`, path: `${path}.${key}` });
        return false;
      }
    }
    if ("description" in value && (!isNonEmptyString(value.description) || value.description.length > 200)) {
      diagnostics.push({ code: "contract_definition_invalid", message: "description must be a bounded non-empty string", path: `${path}.description` });
      return false;
    }
    if (!isRecord(value.fields)) {
      diagnostics.push({ code: "contract_definition_invalid", message: "object schema requires fields", path });
      return false;
    }
    const fieldNames = Object.keys(value.fields);
    for (const name of fieldNames) {
      if (DANGEROUS_KEYS.has(name)) {
        diagnostics.push({ code: "contract_definition_invalid", message: `unsafe field ${name}`, path: `${path}.fields.${name}` });
        return false;
      }
    }
    if (fieldNames.length > 128) {
      diagnostics.push({ code: "contract_definition_invalid", message: "object schema exceeds 128 fields", path });
      return false;
    }
    if ("optional" in value) {
      if (!Array.isArray(value.optional) || !value.optional.every(isNonEmptyString)) {
        diagnostics.push({ code: "contract_definition_invalid", message: "optional must be a string array", path });
        return false;
      }
      for (const name of value.optional) {
        if (!(name in value.fields)) {
          diagnostics.push({ code: "contract_definition_invalid", message: `optional field ${name} is not declared`, path });
          return false;
        }
      }
    }
    if ("additional" in value && typeof value.additional !== "boolean") {
      diagnostics.push({ code: "contract_definition_invalid", message: "additional must be a boolean", path });
      return false;
    }
    let valid = true;
    for (const name of fieldNames) {
      valid = validateSkillDataSchema(value.fields[name], `${path}.fields.${name}`, depth + 1, diagnostics) && valid;
    }
    return valid;
  }
  diagnostics.push({ code: "contract_definition_invalid", message: `unsupported schema type ${String(type)}`, path });
  return false;
}

function validateContractDefinition(
  value: unknown,
  expected: ManifestContractAsset,
  source: string
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  if (!isRecord(value)) {
    return [{ code: "contract_definition_invalid", message: "contract file must be an object", source }];
  }
  for (const key of Object.keys(value)) {
    if (key !== "ref" && key !== "input" && key !== "output") {
      return [{
        code: "contract_definition_invalid",
        message: `unsupported contract field ${key}`,
        path: key,
        source,
      }];
    }
  }
  const ref = readContractRef(value.ref);
  if (!ref) {
    return [{ code: "contract_definition_invalid", message: "contract ref must contain id and version", source }];
  }
  if (ref.id !== expected.id || ref.version !== expected.version) {
    diagnostics.push({
      code: "contract_ref_mismatch",
      message: `contract ref ${ref.id}@${ref.version} does not match manifest ${expected.id}@${expected.version}`,
      path: expected.path,
      source,
    });
  }
  if (!("input" in value) || !("output" in value)) {
    diagnostics.push({ code: "contract_definition_invalid", message: "contract requires input and output", source });
    return diagnostics;
  }
  const inputValid = validateSkillDataSchema(value.input, `contracts.${expected.id}.input`, 0, diagnostics);
  const outputValid = validateSkillDataSchema(value.output, `contracts.${expected.id}.output`, 0, diagnostics);
  if (!inputValid || !outputValid) {
    diagnostics.push({ code: "contract_definition_invalid", message: "contract schema is invalid", source });
  }
  return diagnostics;
}

interface ReadAttempt {
  readonly file: LoadedFile | null;
  readonly error: unknown;
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function loadFile(path: string): Promise<ReadAttempt> {
  try {
    const bytes = await readFile(path);
    return { file: { bytes, sha256: sha256Of(bytes) }, error: null };
  } catch (error) {
    return { file: null, error };
  }
}

function createManifestValidator(schema: unknown): ValidateFunction {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const addFormats = formatsPlugin as unknown as (instance: unknown) => unknown;
  addFormats(ajv);
  return ajv.compile(schema as AnySchema) as ValidateFunction;
}

function schemaErrors(errors: readonly ErrorObject[] | null | undefined): string {
  return (errors ?? [])
    .map((error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`)
    .join("; ");
}

class Preflight {
  readonly input: PreflightInput;
  readonly diagnostics: Diagnostic[] = [];
  private readonly files = new Map<string, ReadAttempt>();
  readonly rootReal: string;

  constructor(input: PreflightInput, rootReal: string) {
    this.input = input;
    this.rootReal = rootReal;
  }

  fail(diagnostic: Diagnostic): void {
    this.diagnostics.push(diagnostic);
  }

  hasFailures(): boolean {
    return this.diagnostics.length > 0;
  }

  async readJson(absolutePath: string, source: string): Promise<unknown | null> {
    const attempt = await this.cachedFile(absolutePath);
    if (!attempt.file) {
      this.fail({
        code: "manifest_schema_unreadable",
        message: `schema file is unreadable: ${errorText(attempt.error)}`,
        source,
      });
      return null;
    }
    try {
      return JSON.parse(attempt.file.bytes.toString("utf8")) as unknown;
    } catch (error) {
      this.fail({
        code: "manifest_schema_unreadable",
        message: `schema file contains invalid JSON: ${errorText(error)}`,
        source,
      });
      return null;
    }
  }

  async cachedFile(absolutePath: string): Promise<ReadAttempt> {
    const cached = this.files.get(absolutePath);
    if (cached) return cached;
    const attempt = await loadFile(absolutePath);
    this.files.set(absolutePath, attempt);
    return attempt;
  }

  resolveInside(relativePath: string, source: string, code: "asset_path_invalid" | "artifact_outside_root"): string | null {
    if (
      isAbsolute(relativePath) ||
      relativePath.includes("\\") ||
      relativePath.split("/").some((part) => part === ".." || part === "") ||
      !/^[A-Za-z0-9._/-]+$/.test(relativePath)
    ) {
      this.fail({ code, message: `invalid package-relative path ${relativePath}`, source });
      return null;
    }
    return resolve(this.rootReal, relativePath);
  }

  async checkedFile(
    relativePath: string,
    source: string,
    kind: "asset" | "artifact" = "asset"
  ): Promise<LoadedFile | null> {
    const missing: DiagnosticCode = kind === "artifact" ? "artifact_missing" : "asset_missing";
    const outside: DiagnosticCode = kind === "artifact" ? "artifact_outside_root" : "asset_outside_root";
    const resolved = this.resolveInside(relativePath, source, kind === "artifact" ? "artifact_outside_root" : "asset_path_invalid");
    if (!resolved) return null;
    let real: string;
    try {
      real = await realpath(resolved);
    } catch (error) {
      this.fail({ code: missing, message: `file does not exist: ${relativePath} (${errorText(error)})`, source });
      return null;
    }
    if (!isInside(this.rootReal, real)) {
      this.fail({ code: outside, message: `path escapes the asset root: ${relativePath}`, source });
      return null;
    }
    const attempt = await this.cachedFile(real);
    if (!attempt.file) {
      this.fail({ code: missing, message: `file is unreadable: ${relativePath} (${errorText(attempt.error)})`, source });
      return null;
    }
    return attempt.file;
  }
}

async function runPreflight(input: PreflightInput): Promise<PreflightResult> {
  let rootReal: string;
  try {
    rootReal = await realpath(resolve(input.assetRoot));
  } catch {
    return failed([{ code: "asset_missing", message: `asset root is unreadable: ${input.assetRoot}` }]);
  }

  const preflight = new Preflight(input, rootReal);
  const manifestPath = input.manifestPath ?? "ludens.game.json";
  const manifestFile = await preflight.checkedFile(manifestPath, "manifest");
  if (!manifestFile) {
    return failed(preflight.diagnostics.length > 0 ? preflight.diagnostics : [
      { code: "manifest_unreadable", message: `manifest is unreadable: ${manifestPath}`, path: manifestPath },
    ]);
  }

  let manifestValue: unknown;
  try {
    manifestValue = JSON.parse(manifestFile.bytes.toString("utf8")) as unknown;
  } catch (error) {
    return failed([{
      code: "manifest_unreadable",
      message: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      path: manifestPath,
    }]);
  }

  const schemaValue = await preflight.readJson(resolve(input.manifestSchemaPath), "manifest schema");
  if (schemaValue === null) {
    return failed(preflight.diagnostics.length > 0 ? preflight.diagnostics : [
      { code: "manifest_schema_invalid", message: "manifest schema could not be loaded" },
    ]);
  }
  const validator = createManifestValidator(schemaValue);
  if (!validator(manifestValue)) {
    return failed([{
      code: "manifest_schema_invalid",
      message: `manifest does not match the frozen schema: ${schemaErrors(validator.errors)}`,
      path: manifestPath,
    }]);
  }
  const manifest = manifestValue as PackageManifest;
  checkGameScheme(preflight, manifest);
  checkIdentity(preflight, manifest, input.coreView);

  const artifactSha256 = await checkBuiltin(preflight, manifest);
  const resolvedDependencies = checkDependencies(preflight, manifest, input.installedPackages ?? []);

  const references = collectReferences(manifest);
  const integrityIndex = await checkIntegrity(preflight, manifest, manifestPath, references);

  const contractDefinitions = new Map<string, { definition: unknown; source: string }>();
  for (const contract of input.installedContracts ?? []) {
    const key = `${contract.kind}:${contract.id}@${contract.version}`;
    const existing = contractDefinitions.get(key);
    if (existing && !deepEqual(existing.definition, contract.definition)) {
      preflight.fail({
        code: "contract_duplicate",
        message: `installed snapshot contains conflicting definitions for ${contract.id}@${contract.version}`,
        source: contract.source,
      });
    } else if (!existing) {
      contractDefinitions.set(key, { definition: contract.definition, source: contract.source });
    }
  }

  const contracts = await checkContracts(preflight, manifest, contractDefinitions);
  checkKnowledge(preflight, manifest);
  const baseSkills = await checkBaseSkills(preflight, manifest, contracts);
  const observationContracts = await checkSchemaContracts(
    preflight,
    manifest,
    manifest.assets.observationContracts,
    "observation",
    contractDefinitions
  );
  const eventContracts = await checkSchemaContracts(
    preflight,
    manifest,
    manifest.assets.eventContracts,
    "event",
    contractDefinitions
  );

  if (preflight.hasFailures()) return failed(preflight.diagnostics);

  const plan = buildPlan(
    manifest,
    artifactSha256,
    integrityIndex,
    contracts,
    baseSkills,
    observationContracts,
    eventContracts,
    resolvedDependencies
  );
  return { ok: true, plan, diagnostics: [] };
}

function failed(diagnostics: readonly Diagnostic[]): PreflightResult {
  return { ok: false, plan: null, diagnostics };
}

function checkGameScheme(preflight: Preflight, manifest: PackageManifest): void {
  const scheme = manifest.game.supportedVersions.scheme;
  if (scheme !== EXPECTED_GAME_SCHEME) {
    preflight.fail({
      code: "unsupported_version_scheme",
      message: `game.supportedVersions.scheme ${scheme} is not the supported ${EXPECTED_GAME_SCHEME}`,
      path: "game.supportedVersions.scheme",
    });
  }
}

function checkIdentity(preflight: Preflight, manifest: PackageManifest, coreView: CoreViewIdentity): void {
  const pairs: readonly [string, string, string][] = [
    ["adapter.adapterId", manifest.adapter.adapterId, coreView.adapterId],
    ["game.gameId", manifest.game.gameId, coreView.gameId],
    ["adapter.runtimeVersion", manifest.adapter.runtimeVersion, coreView.extensionVersion],
  ];
  for (const [field, declared, view] of pairs) {
    if (declared !== view) {
      preflight.fail({
        code: "identity_conflict",
        message: `${field} ${declared} does not match the Core view ${view}`,
        path: field,
        source: "core-view",
      });
    }
  }
}

async function checkBuiltin(
  preflight: Preflight,
  manifest: PackageManifest
): Promise<string> {
  const moduleId = manifest.adapter.runtime.moduleId;
  const candidates = preflight.input.allowedBuiltins.filter((entry) => entry.moduleId === moduleId);
  if (candidates.length === 0) {
    preflight.fail({
      code: "builtin_not_allowed",
      message: `module ${moduleId} is not in the trusted builtin allowlist`,
      path: "adapter.runtime.moduleId",
      source: "allowlist",
    });
    return "";
  }
  const matches = candidates.filter(
    (entry) =>
      entry.packageId === manifest.packageId &&
      entry.packageVersion === manifest.packageVersion &&
      entry.adapterId === manifest.adapter.adapterId &&
      entry.runtimeVersion === manifest.adapter.runtimeVersion
  );
  if (matches.length === 0) {
    // Stable, order-independent diagnostics: duplicates are collapsed and the
    // remaining descriptions are sorted.
    const mismatched = [
      ...new Set(
        candidates.map((entry) => {
          const fields = [
            entry.packageId === manifest.packageId ? null : "packageId",
            entry.packageVersion === manifest.packageVersion ? null : "packageVersion",
            entry.adapterId === manifest.adapter.adapterId ? null : "adapterId",
            entry.runtimeVersion === manifest.adapter.runtimeVersion ? null : "runtimeVersion",
          ].filter((field): field is string => field !== null);
          return `${entry.packageId}@${entry.packageVersion}/${entry.adapterId}/${entry.runtimeVersion}: ${fields.join(",")}`;
        })
      ),
    ].sort();
    preflight.fail({
      code: "builtin_binding_mismatch",
      message: `allowlist entries for ${moduleId} do not match the package identity: ${mismatched.join("; ")}`,
      path: "adapter",
      source: "allowlist",
    });
    return "";
  }

  // One complete trusted identity may approve exactly one artifact digest.
  // Identical duplicate approvals are deduplicated; conflicting approvals are
  // refused instead of letting array order pick the winner.
  const approvedDigests = [...new Set(matches.map((entry) => normalizeDigest(entry.artifactSha256)))].sort();
  if (approvedDigests.length > 1) {
    preflight.fail({
      code: "builtin_allowlist_conflict",
      message: `allowlist approves conflicting artifact digests for ${manifest.packageId}@${manifest.packageVersion}/${manifest.adapter.adapterId}/${manifest.adapter.runtimeVersion}: ${approvedDigests.join(", ")}`,
      path: "adapter",
      source: "allowlist",
    });
    return "";
  }

  let artifactPath = preflight.input.runtimeArtifactPath;
  if (isAbsolute(artifactPath)) {
    const resolved = resolve(artifactPath);
    try {
      artifactPath = relative(preflight.rootReal, await realpath(resolved)).replaceAll("\\", "/");
    } catch (error) {
      const code = isInside(preflight.rootReal, resolved) ? "artifact_missing" : "artifact_outside_root";
      preflight.fail({
        code,
        message: `runtime artifact is unreadable: ${artifactPath} (${errorText(error)})`,
        source: "runtime",
      });
      return "";
    }
  }
  const loaded = await preflight.checkedFile(artifactPath, "runtime", "artifact");
  if (!loaded) return "";
  const expected = approvedDigests[0] as string;
  if (loaded.sha256 !== expected) {
    preflight.fail({
      code: "artifact_digest_mismatch",
      message: `runtime artifact digest ${loaded.sha256} does not match the approved ${expected}`,
      source: "runtime",
    });
    return "";
  }
  return loaded.sha256;
}

function dependencySatisfied(requirement: DependencyRequirement, version: string): boolean {
  return requirement.version.type === "exact"
    ? version === requirement.version.value
    : requirement.version.values.includes(version);
}

function checkDependencies(
  preflight: Preflight,
  manifest: PackageManifest,
  installed: readonly InstalledPackage[]
): PlannedDependency[] {
  const byId = new Map<string, InstalledPackage>();
  for (const entry of installed) {
    if (byId.has(entry.packageId)) {
      preflight.fail({
        code: "dependency_snapshot_ambiguous",
        message: `installed snapshot declares ${entry.packageId} more than once`,
        path: "installedPackages",
        source: entry.packageId,
      });
      continue;
    }
    byId.set(entry.packageId, entry);
  }

  const rootId = manifest.packageId;
  const root: InstalledPackage = {
    packageId: rootId,
    version: manifest.packageVersion,
    dependencies: manifest.dependencies ?? [],
  };
  const nodeFor = (packageId: string): InstalledPackage | null =>
    packageId === rootId ? root : byId.get(packageId) ?? null;

  // Validate the whole reachable graph, not just the manifest's direct edges.
  // Missing or unsatisfied transitive nodes fail the plan; the plan itself
  // still lists only this package's direct dependencies.
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];

  const visit = (packageId: string): void => {
    if (visiting.has(packageId)) {
      const start = stack.indexOf(packageId);
      preflight.fail({
        code: "dependency_cycle",
        message: `dependency cycle: ${[...stack.slice(start), packageId].join(" -> ")}`,
        path: "dependencies",
        source: packageId,
      });
      return;
    }
    if (visited.has(packageId)) return;
    const node = nodeFor(packageId);
    if (!node) return;

    visiting.add(packageId);
    stack.push(packageId);
    for (const requirement of node.dependencies ?? []) {
      const target = nodeFor(requirement.packageId);
      if (!target) {
        preflight.fail({
          code: "dependency_missing",
          message: `${requirement.packageId} required by ${packageId} is not installed`,
          path: "dependencies",
          source: requirement.packageId,
        });
        continue;
      }
      if (!dependencySatisfied(requirement, target.version)) {
        preflight.fail({
          code: "dependency_version_mismatch",
          message: `${requirement.packageId}@${target.version} required by ${packageId} does not satisfy the declared requirement`,
          path: "dependencies",
          source: requirement.packageId,
        });
      }
      visit(requirement.packageId);
    }
    stack.pop();
    visiting.delete(packageId);
    visited.add(packageId);
  };
  visit(rootId);

  const resolved: PlannedDependency[] = [];
  for (const dependency of root.dependencies ?? []) {
    const target = nodeFor(dependency.packageId);
    if (!target) continue;
    resolved.push({ packageId: dependency.packageId, version: target.version });
  }
  resolved.sort((left, right) => left.packageId.localeCompare(right.packageId));
  return resolved;
}

function collectReferences(manifest: PackageManifest): ReferencedAsset[] {
  const references: ReferencedAsset[] = [];
  for (const knowledge of manifest.assets.knowledge) {
    references.push({ path: knowledge.path, role: "knowledge", source: knowledge.assetId });
  }
  for (const contract of manifest.assets.contracts) {
    references.push({ path: contract.path, role: "contract", source: contract.id });
  }
  for (const skill of manifest.assets.skills.base) {
    references.push({ path: skill.path, role: "base-skill", source: skill.skillId });
  }
  for (const skill of manifest.assets.skills.derived) {
    references.push({ path: skill.path, role: "derived-skill", source: skill.skillId });
  }
  for (const contract of manifest.assets.observationContracts) {
    references.push({ path: contract.path, role: "observation", source: contract.id });
  }
  for (const contract of manifest.assets.eventContracts) {
    references.push({ path: contract.path, role: "event", source: contract.id });
  }
  return references;
}

async function checkIntegrity(
  preflight: Preflight,
  manifest: PackageManifest,
  manifestPath: string,
  references: readonly ReferencedAsset[]
): Promise<Map<string, IntegrityRecord>> {
  const integrity = new Map<string, IntegrityRecord>();
  const seen = new Set<string>();
  for (const entry of manifest.integrity.files) {
    if (!preflight.resolveInside(entry.path, "integrity", "asset_path_invalid")) continue;
    if (seen.has(entry.path)) {
      preflight.fail({
        code: "integrity_duplicate",
        message: `duplicate integrity record for ${entry.path}`,
        path: entry.path,
      });
      continue;
    }
    seen.add(entry.path);
    if (entry.path === manifestPath || entry.path === "assets/ludens.game.json" || entry.path === "ludens.game.json") {
      preflight.fail({
        code: "manifest_self_hash",
        message: "the manifest must not hash itself",
        path: entry.path,
      });
      continue;
    }
    integrity.set(entry.path, {
      sha256: normalizeDigest(entry.sha256),
      bytes: entry.bytes,
      asset: references.find((reference) => reference.path === entry.path) ?? {
        path: entry.path,
        role: "unreferenced",
        source: "integrity",
      },
    });
  }

  for (const reference of references) {
    if (!preflight.resolveInside(reference.path, reference.source, "asset_path_invalid")) continue;
    if (!integrity.has(reference.path)) {
      preflight.fail({
        code: "integrity_missing",
        message: `no integrity record for ${reference.path}`,
        path: reference.path,
        source: reference.source,
      });
    }
  }

  for (const [path, record] of integrity) {
    const loaded = await preflight.checkedFile(path, record.asset.source);
    if (!loaded) continue;
    if (loaded.bytes.length !== record.bytes) {
      preflight.fail({
        code: "integrity_bytes_mismatch",
        message: `${path} is ${loaded.bytes.length} bytes but integrity says ${record.bytes}`,
        path,
        source: record.asset.source,
      });
    }
    if (loaded.sha256 !== record.sha256) {
      preflight.fail({
        code: "integrity_digest_mismatch",
        message: `${path} digest ${loaded.sha256} does not match ${record.sha256}`,
        path,
        source: record.asset.source,
      });
    }
  }

  return integrity;
}

async function checkContracts(
  preflight: Preflight,
  manifest: PackageManifest,
  registry: Map<string, { definition: unknown; source: string }>
): Promise<{ planned: PlannedContract[]; refs: Set<string> }> {
  const planned: PlannedContract[] = [];
  const plannedKeys = new Set<string>();
  const refs = new Set<string>();

  for (const contract of manifest.assets.contracts) {
    const file = await preflight.checkedFile(contract.path, contract.id);
    if (!file) continue;
    let definition: unknown;
    try {
      definition = JSON.parse(file.bytes.toString("utf8")) as unknown;
    } catch (error) {
      preflight.fail({
        code: "contract_unreadable",
        message: `invalid contract JSON: ${error instanceof Error ? error.message : String(error)}`,
        path: contract.path,
        source: contract.id,
      });
      continue;
    }
    const errors = validateContractDefinition(definition, contract, contract.id);
    if (errors.length > 0) {
      preflight.fail(errors[0]);
      continue;
    }
    const key = `contract:${contractKey(contract.id, contract.version)}`;
    const existing = registry.get(key);
    if (existing && !deepEqual(existing.definition, definition)) {
      preflight.fail({
        code: "contract_conflict",
        message: `contract ${contract.id}@${contract.version} conflicts with ${existing.source}`,
        path: contract.path,
        source: `package:${manifest.packageId}`,
      });
      // Keep the package definition available to dependent Base checks so a
      // single conflict does not cascade into misleading missing-contract errors.
      refs.add(contractKey(contract.id, contract.version));
      continue;
    }
    if (!existing) registry.set(key, { definition, source: `package:${manifest.packageId}` });
    refs.add(contractKey(contract.id, contract.version));
    if (!plannedKeys.has(key)) {
      plannedKeys.add(key);
      planned.push({
        kind: "contract",
        id: contract.id,
        version: contract.version,
        source: `package:${manifest.packageId}`,
        comparisonDigest: sha256Of(Buffer.from(comparisonJson(definition), "utf8")),
      });
    }
  }
  planned.sort((left, right) => contractKey(left.id, left.version).localeCompare(contractKey(right.id, right.version)));
  return { planned, refs };
}

function checkKnowledge(preflight: Preflight, manifest: PackageManifest): void {
  const domains = new Set<string>();
  for (const domain of manifest.assets.knowledgeDomains) {
    if (domains.has(domain.domainId)) {
      preflight.fail({
        code: "knowledge_domain_duplicate",
        message: `knowledge domain ${domain.domainId} is declared more than once`,
        path: "assets.knowledgeDomains",
        source: domain.domainId,
      });
      continue;
    }
    domains.add(domain.domainId);
  }

  const supported = new Set(supportedValues(manifest.game.supportedVersions));
  // Two asset identities may reference the same file; the plan keeps them as
  // distinct entries, so that is not a silent overwrite. An assetId, however,
  // may only name one path.
  const assetPaths = new Map<string, string>();
  const canonicalOwners = new Map<string, string>();

  for (const knowledge of manifest.assets.knowledge) {
    const previousPath = assetPaths.get(knowledge.assetId);
    if (previousPath !== undefined) {
      preflight.fail({
        code: "knowledge_identity_duplicate",
        message: `knowledge assetId ${knowledge.assetId} is declared more than once (${previousPath}, ${knowledge.path})`,
        path: knowledge.path,
        source: knowledge.assetId,
      });
    } else {
      assetPaths.set(knowledge.assetId, knowledge.path);
    }

    if (!domains.has(knowledge.domainId)) {
      preflight.fail({
        code: "knowledge_domain_missing",
        message: `knowledge ${knowledge.assetId} references unknown domain ${knowledge.domainId}`,
        path: knowledge.path,
        source: knowledge.assetId,
      });
    }
    if (knowledge.canonicalId !== undefined) {
      if (!knowledge.canonicalId.startsWith(`package:${manifest.packageId}/`)) {
        preflight.fail({
          code: "knowledge_canonical_id_invalid",
          message: `canonicalId must start with package:${manifest.packageId}/`,
          path: knowledge.path,
          source: knowledge.assetId,
        });
      }
      const canonicalOwner = canonicalOwners.get(knowledge.canonicalId);
      if (canonicalOwner !== undefined && canonicalOwner !== knowledge.assetId) {
        preflight.fail({
          code: "knowledge_canonical_id_conflict",
          message: `canonicalId ${knowledge.canonicalId} is already used by ${canonicalOwner}`,
          path: knowledge.path,
          source: knowledge.assetId,
        });
      } else if (canonicalOwner === undefined) {
        canonicalOwners.set(knowledge.canonicalId, knowledge.assetId);
      }
    }
    const gameVersion = knowledge.applicability?.gameVersion;
    if (gameVersion !== undefined && !supported.has(gameVersion)) {
      preflight.fail({
        code: "knowledge_applicability_invalid",
        message: `knowledge applicability ${gameVersion} is outside the package support set`,
        path: knowledge.path,
        source: knowledge.assetId,
      });
    }
  }
}

async function checkBaseSkills(
  preflight: Preflight,
  manifest: PackageManifest,
  contracts: { refs: Set<string> }
): Promise<PlannedBaseSkill[]> {
  const planned: PlannedBaseSkill[] = [];
  const supported = manifest.game.supportedVersions;

  for (const declared of manifest.assets.skills.base) {
    const file = await preflight.checkedFile(declared.path, declared.skillId);
    if (!file) continue;
    let value: unknown;
    try {
      value = JSON.parse(file.bytes.toString("utf8")) as unknown;
    } catch (error) {
      preflight.fail({
        code: "base_declaration_invalid",
        message: `invalid Base declaration JSON: ${error instanceof Error ? error.message : String(error)}`,
        path: declared.path,
        source: declared.skillId,
      });
      continue;
    }
    if (!isRecord(value) || !isRecord(value.definition) || !isRecord(value.implementation)) {
      preflight.fail({
        code: "base_declaration_invalid",
        message: "Base declaration requires definition and implementation objects",
        path: declared.path,
        source: declared.skillId,
      });
      continue;
    }
    const definition = value.definition;
    const implementation = value.implementation;
    if ("providerRegistrationRevision" in value || "providerRegistrationRevision" in definition || "providerRegistrationRevision" in implementation) {
      preflight.fail({
        code: "base_declaration_invalid",
        message: "providerRegistrationRevision is computed by the loader and must not appear in the package",
        path: declared.path,
        source: declared.skillId,
      });
      continue;
    }
    if (definition.kind !== "base" || definition.namespace !== manifest.skillNamespace) {
      preflight.fail({
        code: "base_namespace_mismatch",
        message: `Base namespace ${String(definition.namespace)} must equal ${manifest.skillNamespace}`,
        path: declared.path,
        source: declared.skillId,
      });
      continue;
    }
    if (
      !isNonEmptyString(definition.skillId) ||
      !isNonEmptyString(definition.version) ||
      !isNonEmptyString(definition.description) ||
      definition.skillId !== declared.skillId ||
      definition.version !== declared.version
    ) {
      preflight.fail({
        code: "base_manifest_mismatch",
        message: "Base skillId/version/description must match the manifest item",
        path: declared.path,
        source: declared.skillId,
      });
      continue;
    }
    if (
      !isNonEmptyString(implementation.bindingKey) ||
      !isNonEmptyString(implementation.implementationId) ||
      !isNonEmptyString(implementation.implementationVersion) ||
      implementation.bindingKey !== declared.bindingKey ||
      implementation.implementationId !== declared.implementationId ||
      implementation.implementationVersion !== declared.implementationVersion
    ) {
      preflight.fail({
        code: "base_manifest_mismatch",
        message: "implementation binding must match the manifest item exactly",
        path: declared.path,
        source: declared.skillId,
      });
      continue;
    }
    const requirement = readRequirement(definition.gameVersionRequirement);
    if (!requirement || !requirementIncluded(requirement, supported)) {
      preflight.fail({
        code: "base_game_version_incompatible",
        message: "Base gameVersionRequirement is not contained by game.supportedVersions",
        path: declared.path,
        source: declared.skillId,
      });
      continue;
    }
    const inputContract = readContractRef(definition.inputContract);
    const outputContract = readContractRef(definition.outputContract);
    if (!inputContract || !outputContract) {
      preflight.fail({
        code: "base_declaration_invalid",
        message: "Base requires inputContract and outputContract refs",
        path: declared.path,
        source: declared.skillId,
      });
      continue;
    }
    for (const contract of [inputContract, outputContract]) {
      if (!contracts.refs.has(contractKey(contract.id, contract.version))) {
        preflight.fail({
          code: "base_contract_missing",
          message: `Base ${declared.skillId} references missing contract ${contract.id}@${contract.version}`,
          path: declared.path,
          source: declared.skillId,
        });
      }
    }
    const execution = isRecord(definition.execution) ? definition.execution : null;
    const executionContract = execution && execution.type === "base" ? readContractRef(execution.contract) : null;
    if (!executionContract) {
      preflight.fail({
        code: "base_declaration_invalid",
        message: "Base requires execution.contract",
        path: declared.path,
        source: declared.skillId,
      });
      continue;
    }
    if (definition.dependencyRefs !== undefined && (!Array.isArray(definition.dependencyRefs) || definition.dependencyRefs.length > 0)) {
      preflight.fail({
        code: "base_declaration_invalid",
        message: "v1 Base dependencyRefs must be empty",
        path: declared.path,
        source: declared.skillId,
      });
      continue;
    }
    planned.push({
      path: declared.path,
      skillId: declared.skillId,
      version: declared.version,
      bindingKey: declared.bindingKey,
      implementationId: declared.implementationId,
      implementationVersion: declared.implementationVersion,
      inputContract,
      outputContract,
      executionContract,
    });
  }

  if (manifest.assets.skills.derived.length > 0) {
    for (const derived of manifest.assets.skills.derived) {
      preflight.fail({
        code: "derived_deferred",
        message: `Derived Skill ${derived.skillId}@${derived.version} is deferred; B02 does not import Derived assets`,
        path: derived.path,
        source: derived.skillId,
      });
    }
  }

  planned.sort((left, right) => `${left.skillId}@${left.version}`.localeCompare(`${right.skillId}@${right.version}`));
  return planned;
}

async function checkSchemaContracts(
  preflight: Preflight,
  manifest: PackageManifest,
  contracts: readonly ManifestContractAsset[],
  kind: "observation" | "event",
  registry: Map<string, { definition: unknown; source: string }>
): Promise<PlannedContract[]> {
  const planned: PlannedContract[] = [];
  const plannedKeys = new Set<string>();
  for (const contract of contracts) {
    const file = await preflight.checkedFile(contract.path, contract.id);
    if (!file) continue;
    let schema: unknown;
    try {
      schema = JSON.parse(file.bytes.toString("utf8")) as unknown;
    } catch (error) {
      preflight.fail({
        code: kind === "observation" ? "observation_schema_invalid" : "event_schema_invalid",
        message: `invalid ${kind} schema JSON: ${error instanceof Error ? error.message : String(error)}`,
        path: contract.path,
        source: contract.id,
      });
      continue;
    }
    if (!isRecord(schema)) {
      preflight.fail({
        code: kind === "observation" ? "observation_schema_invalid" : "event_schema_invalid",
        message: `${kind} schema must be a JSON object`,
        path: contract.path,
        source: contract.id,
      });
      continue;
    }
    if ("$schema" in schema && schema.$schema !== JSON_SCHEMA_2020_12) {
      preflight.fail({
        code: kind === "observation" ? "observation_schema_invalid" : "event_schema_invalid",
        message: `${kind} schema must use JSON Schema 2020-12`,
        path: contract.path,
        source: contract.id,
      });
      continue;
    }
    try {
      createManifestValidator(schema);
    } catch (error) {
      preflight.fail({
        code: kind === "observation" ? "observation_schema_invalid" : "event_schema_invalid",
        message: `${kind} schema is not a valid JSON Schema: ${error instanceof Error ? error.message : String(error)}`,
        path: contract.path,
        source: contract.id,
      });
      continue;
    }
    const key = `${kind}:${contractKey(contract.id, contract.version)}`;
    const existing = registry.get(key);
    if (existing && !deepEqual(existing.definition, schema)) {
      preflight.fail({
        code: "contract_conflict",
        message: `${kind} contract ${contract.id}@${contract.version} conflicts with ${existing.source}`,
        path: contract.path,
        source: `package:${manifest.packageId}`,
      });
      continue;
    }
    if (!existing) registry.set(key, { definition: schema, source: `package:${manifest.packageId}` });
    if (!plannedKeys.has(key)) {
      plannedKeys.add(key);
      planned.push({
        kind,
        id: contract.id,
        version: contract.version,
        source: `package:${manifest.packageId}`,
        comparisonDigest: sha256Of(Buffer.from(comparisonJson(schema), "utf8")),
      });
    }
  }
  planned.sort((left, right) => contractKey(left.id, left.version).localeCompare(contractKey(right.id, right.version)));
  return planned;
}

function buildPlan(
  manifest: PackageManifest,
  artifactSha256: string,
  integrity: Map<string, IntegrityRecord>,
  contracts: { planned: PlannedContract[] },
  baseSkills: readonly PlannedBaseSkill[],
  observationContracts: readonly PlannedContract[],
  eventContracts: readonly PlannedContract[],
  dependencies: readonly PlannedDependency[]
): InstallPlan {

  const assets = [...integrity.entries()]
    .filter(([, record]) => record.asset.role !== "unreferenced")
    .map(([path, record]) => ({ path, bytes: record.bytes, sha256: record.sha256 }))
    .sort((left, right) => left.path.localeCompare(right.path));

  const knowledge = manifest.assets.knowledge
    .map((entry) => ({
      assetId: entry.assetId,
      domainId: entry.domainId,
      path: entry.path,
      sha256: integrity.get(entry.path)?.sha256 ?? "",
    }))
    .sort((left, right) => left.assetId.localeCompare(right.assetId));

  const steps: PlanStep[] = [
    ...dependencies.map((dependency) => ({
      kind: "dependency" as const,
      id: dependency.packageId,
      version: dependency.version,
      source: "installed-snapshot",
    })),
    ...[...manifest.assets.knowledgeDomains]
      .sort((left, right) => left.domainId.localeCompare(right.domainId))
      .map((domain) => ({ kind: "knowledgeDomain" as const, id: domain.domainId, source: `package:${manifest.packageId}` })),
    ...knowledge.map((entry) => ({
      kind: "knowledge" as const,
      id: entry.assetId,
      source: `package:${manifest.packageId}`,
    })),
    ...contracts.planned.map((contract) => ({
      kind: "contract" as const,
      id: contract.id,
      version: contract.version,
      source: contract.source,
    })),
    ...baseSkills.map((skill) => ({
      kind: "baseSkill" as const,
      id: skill.skillId,
      version: skill.version,
      source: `package:${manifest.packageId}`,
    })),
    ...observationContracts.map((contract) => ({
      kind: "observationContract" as const,
      id: contract.id,
      version: contract.version,
      source: contract.source,
    })),
    ...eventContracts.map((contract) => ({
      kind: "eventContract" as const,
      id: contract.id,
      version: contract.version,
      source: contract.source,
    })),
  ];

  const plan: InstallPlan = {
    package: {
      packageId: manifest.packageId,
      packageVersion: manifest.packageVersion,
      gameId: manifest.game.gameId,
      gameVersionRequirement: manifest.game.supportedVersions,
      adapterId: manifest.adapter.adapterId,
      runtimeVersion: manifest.adapter.runtimeVersion,
      moduleId: manifest.adapter.runtime.moduleId,
      artifactSha256,
    },
    dependencies,
    contracts: contracts.planned,
    knowledgeDomains: [...manifest.assets.knowledgeDomains].sort((left, right) =>
      left.domainId.localeCompare(right.domainId)
    ),
    knowledge,
    skills: {
      base: baseSkills,
      derived: [],
    },
    observationContracts,
    eventContracts,
    assets,
    steps,
    stages: [
      { layer: "l5.2", action: "ingest knowledge assets", batch: "B15/B16", itemCount: knowledge.length },
      { layer: "l6", action: "register Base Skills and record validation", batch: "B15", itemCount: baseSkills.length },
      { layer: "composition", action: "activate the allowlisted builtin", batch: "B16", itemCount: 1 },
    ],
  };
  return deepFreeze(plan);
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  for (const key of Object.keys(value)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(value);
}

export async function preflightPackage(input: PreflightInput): Promise<PreflightResult> {
  try {
    return await runPreflight(input);
  } catch (error) {
    return failed([{
      code: "preflight_internal_error",
      message: `preflight failed unexpectedly: ${errorText(error)}`,
    }]);
  }
}
