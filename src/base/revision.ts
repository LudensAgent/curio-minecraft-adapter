/**
 * Content identity and the L3-C per-registration provider revision.
 *
 * Both hashes reuse L6's canonicalization. This module must never grow a
 * second JSON canonicalizer: the frozen L6 rule is the only authority for
 * Skill contentHash and for the registration declaration revision.
 */

import { createHash } from "node:crypto";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type { BaseSkillDefinitionInput } from "@ludensagent/capabilities/registry";
import type { ImplementationBinding } from "@ludensagent/capabilities/registry/types";
import {
  canonicalizeJson,
  computeContentHash,
} from "@ludensagent/capabilities/registry/content-hash";
import { CANONICALIZATION_VERSION } from "@ludensagent/capabilities/registry/types";

import type { ParsedMinecraftBaseDeclaration } from "./declaration.ts";

export const BASE_REGISTRATION_REVISION_FORMAT =
  "ludens.base-registration-declaration" as const;
export const BASE_REGISTRATION_REVISION_SCHEMA_VERSION = 1 as const;

export type MinecraftBaseRevisionErrorCode =
  | "invalid_provider_id"
  | "content_hash_mismatch";

export class MinecraftBaseRevisionError extends Error {
  readonly code: MinecraftBaseRevisionErrorCode;

  constructor(code: MinecraftBaseRevisionErrorCode, message: string) {
    super(message);
    this.name = "MinecraftBaseRevisionError";
    this.code = code;
  }
}

export interface MinecraftBaseDefinitionIdentity {
  readonly ref: SkillRef;
  readonly contentHash: string;
}

/**
 * Computes the exact L6 contentHash and SkillRef for one declaration. The
 * values are placeholders until L6 stores them; `registerBase` accepts the
 * content hash as `declaredContentHash` and verifies it.
 */
export function minecraftBaseDefinitionIdentity(
  declaration: ParsedMinecraftBaseDeclaration
): MinecraftBaseDefinitionIdentity {
  const contentHash = computeContentHash(declaration.definition);
  return Object.freeze({
    contentHash,
    ref: Object.freeze({
      namespace: declaration.definition.namespace,
      skillId: declaration.definition.skillId,
      version: declaration.definition.version,
      contentHash,
    }),
  });
}

export interface MinecraftBaseRegistrationRevisionInput {
  /** Trusted composition provider identity; never derived from the package. */
  readonly providerId: string;
  readonly definition: BaseSkillDefinitionInput;
  readonly implementation: ImplementationBinding;
  /**
   * Precomputed L6 contentHash. It is accepted only when it equals
   * `computeContentHash(definition)`; the formula never trusts an unrelated
   * digest. Omit it to compute the hash here.
   */
  readonly contentHash?: string;
}

/**
 * L3-C §2.3.2 per-registration revision. The envelope contains no package,
 * world, port, owner or adapter-instance value, so the same exact SkillRef and
 * binding reproduce the same revision.
 */
export function minecraftBaseProviderRegistrationRevision(
  input: MinecraftBaseRegistrationRevisionInput
): string {
  if (
    typeof input.providerId !== "string" ||
    input.providerId.trim().length === 0
  ) {
    throw new MinecraftBaseRevisionError(
      "invalid_provider_id",
      "providerId must be a non-empty trusted composition value"
    );
  }
  const contentHash = computeContentHash(input.definition);
  if (
    input.contentHash !== undefined &&
    input.contentHash !== contentHash
  ) {
    throw new MinecraftBaseRevisionError(
      "content_hash_mismatch",
      "the supplied contentHash is not L6 computeContentHash(definition)"
    );
  }
  const canonical = canonicalizeJson(
    {
      format: BASE_REGISTRATION_REVISION_FORMAT,
      schemaVersion: BASE_REGISTRATION_REVISION_SCHEMA_VERSION,
      canonicalizationVersion: CANONICALIZATION_VERSION,
      providerId: input.providerId,
      ref: {
        namespace: input.definition.namespace,
        skillId: input.definition.skillId,
        version: input.definition.version,
        contentHash,
      },
      implementation: {
        bindingKey: input.implementation.bindingKey,
        implementationId: input.implementation.implementationId,
        implementationVersion: input.implementation.implementationVersion,
      },
    },
    "baseRegistrationDeclaration"
  );
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}
