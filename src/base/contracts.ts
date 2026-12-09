/**
 * Trusted contract set -> L6 ContractResolver.
 *
 * The composition reads contract assets only after its package preflight. This
 * helper validates each definition with L6's own reader and rejects
 * conflicting duplicate refs. It is not a contract registry: the returned
 * resolver only answers exact {id, version} lookups from the supplied set.
 */

import type { ContractRef } from "@ludensagent/capabilities/registry";
import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import {
  readContractDefinition,
  type ContractDefinition,
  type ContractResolver,
} from "@ludensagent/capabilities/validation/contracts";

import { minecraftBaseContractKey } from "./declaration.ts";
import { isRecord } from "./validation.ts";

export type MinecraftBaseContractErrorCode =
  | "invalid_contract"
  | "contract_conflict";

export class MinecraftBaseContractError extends Error {
  readonly code: MinecraftBaseContractErrorCode;
  override readonly cause?: unknown;

  constructor(
    code: MinecraftBaseContractErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message);
    this.name = "MinecraftBaseContractError";
    this.code = code;
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

function readDeclaredRef(value: unknown): ContractRef {
  if (!isRecord(value) || !isRecord(value.ref)) {
    throw new MinecraftBaseContractError(
      "invalid_contract",
      "contract must declare a ref object"
    );
  }
  const { id, version } = value.ref;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    typeof version !== "string" ||
    version.length === 0
  ) {
    throw new MinecraftBaseContractError(
      "invalid_contract",
      "contract ref.id and ref.version must be non-empty strings"
    );
  }
  return { id, version };
}

/**
 * Builds the exact resolver L6's SkillValidator consumes. A definition that
 * does not match its declared ref is rejected rather than made resolvable
 * under a nearby key.
 */
export function createMinecraftBaseContractResolver(
  definitions: readonly unknown[]
): ContractResolver {
  if (!Array.isArray(definitions)) {
    throw new MinecraftBaseContractError(
      "invalid_contract",
      "contract definitions must be an array"
    );
  }
  const parsed = new Map<string, { readonly definition: ContractDefinition; readonly canonical: string }>();
  for (const value of definitions) {
    const ref = readDeclaredRef(value);
    let definition: ContractDefinition;
    try {
      definition = readContractDefinition(value, ref);
    } catch (error) {
      throw new MinecraftBaseContractError(
        "invalid_contract",
        `contract ${minecraftBaseContractKey(ref)} is invalid: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error }
      );
    }
    const canonical = canonicalizeJson(value, minecraftBaseContractKey(ref));
    const key = minecraftBaseContractKey(ref);
    const existing = parsed.get(key);
    if (existing !== undefined) {
      if (existing.canonical !== canonical) {
        throw new MinecraftBaseContractError(
          "contract_conflict",
          `contract ${key} is declared with different definitions`
        );
      }
      continue;
    }
    parsed.set(key, { definition, canonical });
  }

  return Object.freeze({
    async resolve(refValue: ContractRef): Promise<ContractDefinition | null> {
      if (
        typeof refValue !== "object" ||
        refValue === null ||
        typeof refValue.id !== "string" ||
        typeof refValue.version !== "string"
      ) {
        return null;
      }
      return parsed.get(minecraftBaseContractKey(refValue))?.definition ?? null;
    },
  });
}
