/**
 * Canonical identity for durable operations: key-order independence and
 * rejection of values that cannot be compared safely across processes.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  canonicalOperationJson,
  MAX_OPERATION_EFFECTS,
  MAX_OPERATION_INPUT_BYTES,
  MinecraftOperationInputError,
  normalizeOperationEffects,
  normalizeOperationInputs,
  operationEffectsFingerprint,
  sameImplementationIdentity,
} from "../src/operations/identity.ts";

test("inputs are canonical across key order and preserve arrays", () => {
  const left = normalizeOperationInputs({
    position: { z: 3, x: 1, y: 2 },
    nested: [{ b: 2, a: 1 }, null, true, "text"],
  });
  const right = normalizeOperationInputs({
    nested: [{ a: 1, b: 2 }, null, true, "text"],
    position: { y: 2, x: 1, z: 3 },
  });
  assert.equal(left.fingerprint, right.fingerprint);
  assert.deepEqual(left.value, right.value);
  assert.equal(
    canonicalOperationJson({ b: 1, a: 2 }),
    canonicalOperationJson({ a: 2, b: 1 })
  );
});

test("undefined object values are omitted, but undefined array entries are invalid", () => {
  assert.deepEqual(normalizeOperationInputs({ a: 1, b: undefined }).value, { a: 1 });
  assert.throws(
    () => normalizeOperationInputs({ list: [1, undefined] }),
    (error: unknown) =>
      error instanceof MinecraftOperationInputError && error.code === "invalid_input"
  );
});

test("unsafe inputs are rejected before any durable dispatch", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const cases: unknown[] = [
    null,
    [],
    "text",
    { value: Number.NaN },
    { value: Number.POSITIVE_INFINITY },
    { value: new Date() },
    { value: new Map() },
    { fn: () => undefined },
    { big: 1n },
    cyclic,
  ];
  for (const value of cases) {
    assert.throws(
      () => normalizeOperationInputs(value),
      (error: unknown) => error instanceof MinecraftOperationInputError
    );
  }
  assert.throws(
    () => normalizeOperationInputs({ text: "x".repeat(MAX_OPERATION_INPUT_BYTES + 1) }),
    (error: unknown) =>
      error instanceof MinecraftOperationInputError && error.code === "inputs_too_large"
  );
});

test("effect declarations are merged, sorted and bounded", () => {
  const effects = normalizeOperationEffects([
    { effectKey: "item:snowball", amount: 1 },
    { effectKey: "block:edit", amount: 2 },
    { effectKey: "item:snowball", amount: 2 },
  ]);
  assert.deepEqual(effects, [
    { effectKey: "block:edit", amount: 2 },
    { effectKey: "item:snowball", amount: 3 },
  ]);
  assert.equal(
    operationEffectsFingerprint(effects),
    operationEffectsFingerprint([
      { effectKey: "item:snowball", amount: 3 },
      { effectKey: "block:edit", amount: 2 },
    ])
  );
  assert.deepEqual(normalizeOperationEffects(undefined), []);
});

test("invalid effect declarations are rejected", () => {
  const cases: unknown[] = [
    "effects",
    [{ effectKey: "", amount: 1 }],
    [{ effectKey: "x", amount: -1 }],
    [{ effectKey: "x", amount: Number.NaN }],
    [{ amount: 1 }],
    [null],
    Array.from({ length: MAX_OPERATION_EFFECTS + 1 }, () => ({
      effectKey: "x",
      amount: 1,
    })),
  ];
  for (const value of cases) {
    assert.throws(
      () => normalizeOperationEffects(value),
      (error: unknown) => error instanceof MinecraftOperationInputError
    );
  }
});

test("implementation identity requires all five fields to match", () => {
  const identity = {
    registrationId: "reg",
    providerRegistrationRevision: "rev",
    bindingKey: "binding",
    implementationId: "impl",
    implementationVersion: "1",
  };
  assert.equal(sameImplementationIdentity(identity, { ...identity }), true);
  for (const field of Object.keys(identity) as (keyof typeof identity)[]) {
    assert.equal(
      sameImplementationIdentity(identity, { ...identity, [field]: "other" }),
      false,
      field
    );
  }
});
