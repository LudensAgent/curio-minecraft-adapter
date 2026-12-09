/**
 * Canonical operation identity for the B06 ledger.
 *
 * Inputs and declared effects are reduced to a deterministic JSON form before
 * they are fingerprinted. Object key order therefore cannot create a false
 * conflict, while a changed implementation, target or amount does.
 */

import { createHash } from "node:crypto";

import type { AdapterEffectDeclaration } from "@ludensagent/execution/contracts";

export const MAX_OPERATION_INPUT_BYTES = 16_384;
export const MAX_OPERATION_EFFECTS = 64;

export type MinecraftOperationJson =
  | null
  | boolean
  | number
  | string
  | readonly MinecraftOperationJson[]
  | { readonly [key: string]: MinecraftOperationJson };

export class MinecraftOperationInputError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MinecraftOperationInputError";
    this.code = code;
  }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function jsonValue(
  value: unknown,
  path: string,
  seen: Set<object>
): MinecraftOperationJson {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new MinecraftOperationInputError(
        "invalid_input",
        `${path} must be a finite number`
      );
    }
    return value;
  }
  if (typeof value !== "object") {
    throw new MinecraftOperationInputError(
      "invalid_input",
      `${path} must be JSON data, got ${typeof value}`
    );
  }
  if (seen.has(value)) {
    throw new MinecraftOperationInputError("invalid_input", `${path} is cyclic`);
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry, index) => {
        if (entry === undefined) {
          throw new MinecraftOperationInputError(
            "invalid_input",
            `${path}[${index}] must not be undefined`
          );
        }
        return jsonValue(entry, `${path}[${index}]`, seen);
      });
    }
    if (!isPlainRecord(value)) {
      throw new MinecraftOperationInputError(
        "invalid_input",
        `${path} must be a plain object`
      );
    }
    const result: Record<string, MinecraftOperationJson> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry === undefined) continue;
      result[key] = jsonValue(entry, `${path}.${key}`, seen);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

export function canonicalOperationJson(value: unknown): string {
  return JSON.stringify(jsonValue(value, "inputs", new Set()));
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export interface NormalizedOperationInputs {
  readonly value: Readonly<Record<string, MinecraftOperationJson>>;
  readonly fingerprint: string;
}

export function normalizeOperationInputs(inputs: unknown): NormalizedOperationInputs {
  if (!isPlainRecord(inputs)) {
    throw new MinecraftOperationInputError(
      "invalid_input",
      "operation inputs must be a plain object"
    );
  }
  const text = canonicalOperationJson(inputs);
  if (text.length > MAX_OPERATION_INPUT_BYTES) {
    throw new MinecraftOperationInputError(
      "inputs_too_large",
      `operation inputs exceed ${MAX_OPERATION_INPUT_BYTES} bytes`
    );
  }
  const value = jsonValue(inputs, "inputs", new Set()) as Readonly<
    Record<string, MinecraftOperationJson>
  >;
  return { value, fingerprint: sha256Hex(text) };
}

/**
 * Normalizes declared effects to a sorted, de-duplicated list. The
 * fingerprint covers effect keys and amounts only.
 */
export function normalizeOperationEffects(
  effects: unknown
): readonly AdapterEffectDeclaration[] {
  if (effects === undefined) return Object.freeze([]);
  if (!Array.isArray(effects)) {
    throw new MinecraftOperationInputError(
      "invalid_input",
      "declared effects must be an array"
    );
  }
  if (effects.length > MAX_OPERATION_EFFECTS) {
    throw new MinecraftOperationInputError(
      "invalid_input",
      `at most ${MAX_OPERATION_EFFECTS} effects may be declared`
    );
  }
  const amounts = new Map<string, number>();
  for (const entry of effects) {
    if (!isPlainRecord(entry)) {
      throw new MinecraftOperationInputError(
        "invalid_input",
        "each effect must be a plain object"
      );
    }
    const effectKey = entry.effectKey;
    const amount = entry.amount;
    if (typeof effectKey !== "string" || effectKey.length === 0) {
      throw new MinecraftOperationInputError(
        "invalid_input",
        "effectKey must be a non-empty string"
      );
    }
    if (
      typeof amount !== "number" ||
      !Number.isFinite(amount) ||
      amount < 0
    ) {
      throw new MinecraftOperationInputError(
        "invalid_input",
        `effect ${effectKey} must have a finite non-negative amount`
      );
    }
    amounts.set(effectKey, (amounts.get(effectKey) ?? 0) + amount);
  }
  return Object.freeze(
    [...amounts.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([effectKey, amount]) => Object.freeze({ effectKey, amount }))
  );
}

export function operationEffectsFingerprint(
  effects: readonly AdapterEffectDeclaration[]
): string {
  return sha256Hex(
    JSON.stringify(
      [...effects]
        .map((effect) => ({ effectKey: effect.effectKey, amount: effect.amount }))
        .sort((left, right) =>
          left.effectKey < right.effectKey
            ? -1
            : left.effectKey > right.effectKey
              ? 1
              : 0
        )
    )
  );
}

export function sameImplementationIdentity(
  left: {
    readonly registrationId: string;
    readonly providerRegistrationRevision: string;
    readonly bindingKey: string;
    readonly implementationId: string;
    readonly implementationVersion: string;
  },
  right: {
    readonly registrationId: string;
    readonly providerRegistrationRevision: string;
    readonly bindingKey: string;
    readonly implementationId: string;
    readonly implementationVersion: string;
  }
): boolean {
  return (
    left.registrationId === right.registrationId &&
    left.providerRegistrationRevision === right.providerRegistrationRevision &&
    left.bindingKey === right.bindingKey &&
    left.implementationId === right.implementationId &&
    left.implementationVersion === right.implementationVersion
  );
}
