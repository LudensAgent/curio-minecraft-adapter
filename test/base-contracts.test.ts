/**
 * E1: the trusted Base contract set validates with L6's own reader and never
 * resolves a malformed or conflicting definition.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createMinecraftBaseContractResolver,
  type MinecraftBaseContractErrorCode,
} from "../src/base/index.ts";

function contract(id: string, version = "1"): {
  ref: { id: string; version: string };
  input: unknown;
  output: unknown;
} {
  return {
    ref: { id, version },
    input: { type: "null" },
    output: { type: "null" },
  };
}

function assertCode(code: MinecraftBaseContractErrorCode) {
  return (error: unknown) => (error as { code?: string }).code === code;
}

test("exact refs resolve and identical duplicates are deduplicated", async () => {
  const resolver = createMinecraftBaseContractResolver([
    contract("a"),
    contract("a"),
    contract("b"),
  ]);
  assert.deepEqual(await resolver.resolve({ id: "a", version: "1" }), {
    ref: { id: "a", version: "1" },
    input: { type: "null" },
    output: { type: "null" },
  });
  assert.deepEqual(await resolver.resolve({ id: "missing", version: "1" }), null);
  assert.equal(
    await resolver.resolve({ id: 1, version: "1" } as never),
    null
  );
  assert.equal(
    await resolver.resolve({ id: "a", version: 1 } as never),
    null
  );
});

test("conflicting duplicates and malformed contracts fail closed", () => {
  const conflicting = contract("a");
  conflicting.input = { type: "object", fields: { x: { type: "number" } } };
  assert.throws(
    () => createMinecraftBaseContractResolver([contract("a"), conflicting]),
    assertCode("contract_conflict")
  );

  assert.throws(
    () => createMinecraftBaseContractResolver(null as never),
    assertCode("invalid_contract")
  );
  assert.throws(
    () => createMinecraftBaseContractResolver([null]),
    assertCode("invalid_contract")
  );
  assert.throws(
    () => createMinecraftBaseContractResolver([{ input: {}, output: {} }]),
    assertCode("invalid_contract")
  );
  assert.throws(
    () =>
      createMinecraftBaseContractResolver([
        { ref: { id: "", version: "1" }, input: {}, output: {} },
      ]),
    assertCode("invalid_contract")
  );
  assert.throws(
    () =>
      createMinecraftBaseContractResolver([
        { ...contract("a"), input: { type: "object" } },
      ]),
    assertCode("invalid_contract")
  );
  assert.throws(
    () => createMinecraftBaseContractResolver([{ ...contract("a"), extra: 1 }]),
    assertCode("invalid_contract")
  );
});
