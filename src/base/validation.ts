/**
 * Internal strict-shape helpers for the B12 Base declaration and catalog.
 *
 * Every value from a declaration file is unknown input and is validated here
 * before it reaches L6 or the adapter catalog. These helpers stay private to
 * the Base entry; the public types are L6/L4 contracts.
 */

import { DeclarationError } from "../knowledge/index.ts";

export type MinecraftBaseDeclarationErrorCode =
  | "invalid_declaration"
  | "invalid_definition"
  | "invalid_implementation"
  | "invalid_namespace"
  | "namespace_mismatch"
  | "invalid_skill_id"
  | "invalid_version"
  | "invalid_description"
  | "invalid_game_version"
  | "game_version_incompatible"
  | "invalid_contract_ref"
  | "missing_contract"
  | "invalid_execution"
  | "invalid_dependency_refs"
  | "invalid_lineage"
  | "forbidden_field";

export class MinecraftBaseDeclarationError extends DeclarationError<MinecraftBaseDeclarationErrorCode> {
  constructor(
    code: MinecraftBaseDeclarationErrorCode,
    field: string,
    message: string
  ) {
    super("MinecraftBaseDeclarationError", code, field, message);
  }
}

export function fail(
  code: MinecraftBaseDeclarationErrorCode,
  field: string,
  message: string
): never {
  throw new MinecraftBaseDeclarationError(code, field, message);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function recordAt(
  value: unknown,
  field: string,
  code: MinecraftBaseDeclarationErrorCode = "invalid_declaration"
): Record<string, unknown> {
  if (!isRecord(value)) fail(code, field, "must be an object");
  return value;
}

export function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
  code: MinecraftBaseDeclarationErrorCode = "invalid_declaration"
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(code, `${field}.${key}`, "is not a supported field");
    }
  }
}

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "providerRegistrationRevision",
  "registrationId",
  "contentHash",
  "providerId",
  "release",
  "releaseRevision",
  "registeredAt",
]);

/**
 * A package declaration never carries loader- or Registry-owned identity.
 * The check is recursive because a future nested field must not become a
 * back door for the same values.
 */
export function assertNoForbiddenFields(
  value: unknown,
  field: string,
  seen: Set<object> = new Set(),
  exemptKeys: ReadonlySet<string> = new Set()
): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      assertNoForbiddenFields(entry, `${field}[${index}]`, seen, exemptKeys)
    );
    return;
  }
  if (!isRecord(value)) return;
  if (seen.has(value)) {
    fail("invalid_declaration", field, "must not contain circular references");
  }
  seen.add(value);
  for (const [key, entry] of Object.entries(value)) {
    if (exemptKeys.has(key)) continue;
    if (FORBIDDEN_KEYS.has(key)) {
      fail(
        "forbidden_field",
        `${field}.${key}`,
        "is owned by the loader or Registry and must not appear in a package declaration"
      );
    }
    assertNoForbiddenFields(entry, `${field}.${key}`, seen, exemptKeys);
  }
  seen.delete(value);
}

export function readNonEmptyString(
  value: unknown,
  field: string,
  code: MinecraftBaseDeclarationErrorCode
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(code, field, "must be a non-empty string");
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    fail(code, field, "must not contain control characters");
  }
  return value;
}

/** L3 package rule for identifiers; stricter than the L6 non-empty check. */
export function readPackageIdentifier(
  value: unknown,
  field: string,
  code: MinecraftBaseDeclarationErrorCode
): string {
  const text = readNonEmptyString(value, field, code);
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(text)) {
    fail(code, field, "must match ^[a-z0-9][a-z0-9._-]*$");
  }
  return text;
}

/** Exact version string; `latest` is never an exact identity. */
export function readExactVersion(
  value: unknown,
  field: string,
  code: MinecraftBaseDeclarationErrorCode
): string {
  const text = readNonEmptyString(value, field, code);
  if (text === "latest") {
    fail(code, field, "must be an exact version, not latest");
  }
  return text;
}
