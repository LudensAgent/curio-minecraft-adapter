/**
 * B11 E1: operation manuals are deterministic projections of a real Base
 * contract descriptor. Without a descriptor, the operation stays deferred; no
 * manual is invented from a skill name or README text.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  BLOCKED_BY_B12_CONTRACT,
  OperationManualError,
  generateOperationManual,
  operationManualFreshness,
  createKnowledgeAssetPlan,
  operationManualSourceRevision,
  planOperationManuals,
  type BaseOperationManualDescriptor,
} from "../src/knowledge/index.ts";

const PACKAGE_ID = "ludens.minecraft.java";

function descriptor(overrides: Record<string, unknown> = {}): BaseOperationManualDescriptor {
  return {
    operationName: "minecraft.java.place_cell",
    purpose: "Place one declared item into one declared cell.",
    identity: {
      registrationId: "reg-place-cell",
      providerRegistrationRevision: "reg-rev-7",
      bindingKey: "minecraft.java.place_cell",
      implementationId: "impl-place-cell",
      implementationVersion: "1.2.0",
    },
    gameVersion: "1.20.1",
    inputs: [
      {
        name: "cell",
        type: "{ x: integer, y: integer, z: integer }",
        required: true,
        constraints: "loaded block within the granted radius",
      },
      {
        name: "item",
        type: "string",
        required: true,
        constraints: "an item id present in the inventory",
      },
      {
        name: "face",
        type: "string",
        required: false,
        defaultValue: "up",
        constraints: "one of up/down/north/south/east/west",
      },
    ],
    preconditions: ["the target cell is air or replaceable", "the item is in the inventory"],
    effects: [{ effectKey: "block.placed", description: "one block change" }],
    effectBudget: "one block per input cell",
    authorization: ["edit authorization must be true"],
    outputs: ["the changed cell and the remaining item count"],
    evidence: ["observed block identity at the target cell", "inventory readback"],
    statusSemantics: [
      { status: "completed", meaning: "the block is observed at the target cell" },
      { status: "rejected", meaning: "the request was not dispatched" },
      { status: "failed", meaning: "the dispatch failed before a confirmed change" },
      { status: "unknown", meaning: "the effect boundary cannot be confirmed" },
      { status: "cancelled", meaning: "the request was cancelled; inspect residual state" },
    ],
    partialEvidenceSemantics: "a block may have changed even when the inventory readback is unavailable",
    cancellation: ["cancellation before dispatch is safe", "after dispatch the cell must be read before retrying"],
    recovery: ["reconcile the target cell and the operation id before a second attempt"],
    sourceContract: "packages/execution/src/contracts.ts#BaseSkillImplementation",
    ...overrides,
  } as BaseOperationManualDescriptor;
}

test("a valid descriptor produces a deterministic, version-bound manual", () => {
  const manual = generateOperationManual({
    packageId: PACKAGE_ID,
    assetId: "base-manual-place-cell",
    domainId: "minecraft-java-1.20.1-manuals",
    authority: "unknown",
    descriptor: descriptor(),
  });
  const again = generateOperationManual({
    packageId: PACKAGE_ID,
    assetId: "base-manual-place-cell",
    domainId: "minecraft-java-1.20.1-manuals",
    authority: "unknown",
    descriptor: descriptor(),
  });

  assert.equal(manual.markdown, again.markdown);
  assert.equal(
    manual.canonicalId,
    `package:${PACKAGE_ID}/manual/reg-place-cell/impl-place-cell`
  );
  assert.equal(manual.sourceRevision, "reg-rev-7@minecraft.java.place_cell@1.2.0@1.20.1");
  assert.match(manual.descriptorDigest, /^[0-9a-f]{64}$/);
  assert.match(manual.markdown, new RegExp(`- descriptorDigest: ${manual.descriptorDigest}`));
  assert.match(manual.markdown, /^# minecraft\.java\.place_cell/m);
  assert.match(manual.markdown, /implementationId: impl-place-cell/);
  assert.match(manual.markdown, /implementationVersion: 1\.2\.0/);
  assert.match(manual.markdown, /providerRegistrationRevision: reg-rev-7/);
  assert.match(manual.markdown, /bindingKey: minecraft\.java\.place_cell/);
  assert.match(manual.markdown, /\| cell \|/);
  assert.match(manual.markdown, /block\.placed/);
  assert.match(manual.markdown, /one block per input cell/);
  assert.match(manual.markdown, /\| unknown \| the effect boundary cannot be confirmed \|/);
  assert.match(manual.markdown, /a block may have changed even when the inventory readback is unavailable/);
  assert.match(manual.markdown, /packages\/execution\/src\/contracts\.ts#BaseSkillImplementation/);
  assert.deepEqual(manual.declaration, {
    assetId: "base-manual-place-cell",
    domainId: "minecraft-java-1.20.1-manuals",
    mediaType: "text/markdown",
    title: "minecraft.java.place_cell",
    canonicalId: `package:${PACKAGE_ID}/manual/reg-place-cell/impl-place-cell`,
    sourceRevision: "reg-rev-7@minecraft.java.place_cell@1.2.0@1.20.1",
    authority: "unknown",
    applicability: { gameVersion: "1.20.1", edition: "java" },
  });
});

test("a contract without effects or declarations says none instead of inventing them", () => {
  const manual = generateOperationManual({
    packageId: PACKAGE_ID,
    assetId: "base-manual-readonly",
    domainId: "minecraft-java-1.20.1-manuals",
    authority: "unknown",
    descriptor: descriptor({
      inputs: [],
      effects: [],
      effectBudget: undefined,
      outputs: [],
      evidence: [],
      preconditions: [],
      partialEvidenceSemantics: undefined,
    }),
  });
  assert.match(
    manual.markdown,
    /Partial evidence: unknown \(not declared by the contract\); unconfirmed evidence stays unknown\./
  );
  assert.match(manual.markdown, /No inputs declared by the contract\./);
  assert.match(manual.markdown, /No effects declared by the contract\./);
  assert.match(manual.markdown, /Not applicable \(no effects declared\)/);
  assert.match(manual.markdown, /No preconditions declared by the contract\./);
  assert.match(manual.markdown, /No outputs declared by the contract\./);
});

test("missing contract facts are rejected with a typed error", () => {
  const cases: Array<{ name: string; input: Record<string, unknown>; field: string }> = [
    { name: "missing operation name", input: { operationName: "" }, field: "operationName" },
    { name: "missing purpose", input: { purpose: " " }, field: "purpose" },
    { name: "missing registration", input: { identity: { ...descriptor().identity, registrationId: "" } }, field: "identity.registrationId" },
    { name: "missing implementation version", input: { identity: { ...descriptor().identity, implementationVersion: "" } }, field: "identity.implementationVersion" },
    { name: "missing game version", input: { gameVersion: "" }, field: "gameVersion" },
    { name: "missing source contract", input: { sourceContract: "" }, field: "sourceContract" },
    { name: "duplicate input", input: { inputs: [descriptor().inputs[0], descriptor().inputs[0]] }, field: "inputs" },
    { name: "duplicate effect", input: { effects: [descriptor().effects[0], descriptor().effects[0]] }, field: "effects" },
    { name: "duplicate status", input: { statusSemantics: [descriptor().statusSemantics[0], descriptor().statusSemantics[0]] }, field: "statusSemantics" },
    { name: "empty cancellation", input: { cancellation: [] }, field: "cancellation" },
    { name: "empty recovery", input: { recovery: [] }, field: "recovery" },
    { name: "empty status semantics", input: { statusSemantics: [] }, field: "statusSemantics" },
    { name: "inputs is not an array", input: { inputs: {} }, field: "inputs" },
    { name: "required is not boolean", input: { inputs: [{ name: "x", type: "string", required: "yes" }] }, field: "inputs[0].required" },
    { name: "effects is not an array", input: { effects: {} }, field: "effects" },
    { name: "status semantics is not an array", input: { statusSemantics: {} }, field: "statusSemantics" },
    { name: "unknown status", input: { statusSemantics: [{ status: "partial", meaning: "x" }] }, field: "statusSemantics[0].status" },
    { name: "missing input name", input: { inputs: [{ type: "string", required: true }] }, field: "inputs[0].name" },
    { name: "missing effect key", input: { effects: [{ description: "x" }] }, field: "effects[0].effectKey" },
    { name: "empty effect description", input: { effects: [{ effectKey: "a", description: " " }] }, field: "effects[0].description" },
    { name: "empty status meaning", input: { statusSemantics: [{ status: "completed", meaning: "" }] }, field: "statusSemantics[0].meaning" },
    { name: "cancellation is not an array", input: { cancellation: "after dispatch" }, field: "cancellation" },
  ];

  for (const item of cases) {
    assert.throws(
      () =>
        generateOperationManual({
          packageId: PACKAGE_ID,
          assetId: "base-manual-invalid",
          domainId: "manual-domain",
          authority: "unknown",
          descriptor: descriptor(item.input),
        }),
      (error: unknown) => {
        assert.ok(error instanceof OperationManualError, item.name);
        assert.equal(error.field, item.field, item.name);
        return true;
      },
      item.name
    );
  }
});

test("an input without constraints/default and effects without a budget stay explicit", () => {
  const manual = generateOperationManual({
    packageId: PACKAGE_ID,
    assetId: "base-manual-minimal-input",
    domainId: "manual-domain",
    authority: "unknown",
    descriptor: descriptor({
      inputs: [{ name: "cell", type: "string", required: false }],
      effectBudget: undefined,
    }),
  });
  assert.match(manual.markdown, /\| cell \| string \| no \| none declared \| none \|/);
  assert.match(
    manual.markdown,
    /Effect budget: Unknown \(the contract does not declare an effect budget\)\./
  );
});

test("plan keeps unavailable contracts deferred and never generates a manual for them", () => {
  const plan = planOperationManuals({
    packageId: PACKAGE_ID,
    entries: [
      {
        status: "available",
        assetId: "base-manual-place-cell",
        domainId: "manual-domain",
        authority: "unknown",
        descriptor: descriptor(),
      },
      {
        status: "deferred",
        operationName: "minecraft.java.break_cell",
        reason: BLOCKED_BY_B12_CONTRACT,
      },
    ],
  });

  assert.equal(plan.manuals.length, 1);
  assert.equal(plan.manuals[0].declaration.assetId, "base-manual-place-cell");
  assert.deepEqual(plan.deferred, [
    { operationName: "minecraft.java.break_cell", reason: BLOCKED_BY_B12_CONTRACT },
  ]);
});

test("plan rejects duplicate asset ids", () => {
  assert.throws(
    () =>
      planOperationManuals({
        packageId: PACKAGE_ID,
        entries: [
          { status: "available", assetId: "same", domainId: "d", authority: "unknown", descriptor: descriptor() },
          { status: "available", assetId: "same", domainId: "d", authority: "unknown", descriptor: descriptor() },
        ],
      }),
    (error: unknown) => error instanceof OperationManualError && error.field === "assetId"
  );
});

test("plan rejects malformed and ambiguous catalog entries", () => {
  const cases: Array<{ name: string; entries: unknown; field?: string }> = [
    { name: "entries is not an array", entries: {} },
    { name: "unknown entry status", entries: [{ status: "missing" }], field: "status" },
    {
      name: "duplicate deferred operation",
      entries: [
        { status: "deferred", operationName: "op", reason: "blocked_by_B12_contract" },
        { status: "deferred", operationName: "op", reason: "blocked_by_B12_contract" },
      ],
      field: "operationName",
    },
    {
      name: "duplicate available operation",
      entries: [
        { status: "available", assetId: "a", domainId: "d", authority: "unknown", descriptor: descriptor() },
        {
          status: "available",
          assetId: "b",
          domainId: "d",
          authority: "unknown",
          descriptor: descriptor({
            identity: { ...descriptor().identity, implementationId: "other-impl" },
          }),
        },
      ],
      field: "operationName",
    },
    {
      name: "deferred without a reason",
      entries: [{ status: "deferred", operationName: "op" }],
      field: "reason",
    },
    {
      name: "deferred with a non-canonical reason",
      entries: [
        { status: "deferred", operationName: "op", reason: "waiting" },
      ],
      field: "reason",
    },
    {
      name: "duplicate manual canonical id",
      entries: [
        { status: "available", assetId: "a", domainId: "d", authority: "unknown", descriptor: descriptor() },
        {
          status: "available",
          assetId: "b",
          domainId: "d",
          authority: "unknown",
          descriptor: descriptor({ operationName: "other.op" }),
        },
      ],
      field: "canonicalId",
    },
    {
      name: "invalid catalog authority",
      entries: [
        { status: "available", assetId: "a", domainId: "d", authority: "wiki", descriptor: descriptor() },
      ],
      field: "authority",
    },
    {
      name: "invalid catalog verification",
      entries: [
        {
          status: "available",
          assetId: "a",
          domainId: "d",
          authority: "unknown",
          verification: "trusted",
          descriptor: descriptor(),
        },
      ],
      field: "verification",
    },
  ];
  for (const item of cases) {
    assert.throws(
      () =>
        planOperationManuals({
          packageId: PACKAGE_ID,
          entries: item.entries as never,
        }),
      (error: unknown) => {
        assert.ok(error instanceof OperationManualError, item.name);
        if (item.field !== undefined) assert.equal(error.field, item.field, item.name);
        return true;
      },
      item.name
    );
  }

  for (const invalid of [
    null,
    descriptor({ identity: null }),
    descriptor({ inputs: [null] }),
    descriptor({ effects: [null] }),
    descriptor({ statusSemantics: [null] }),
  ]) {
    assert.throws(
      () =>
        generateOperationManual({
          packageId: PACKAGE_ID,
          assetId: "asset",
          domainId: "domain",
          authority: "unknown",
          descriptor: invalid as unknown as BaseOperationManualDescriptor,
        }),
      TypeError
    );
  }
});

test("freshness is stale when the implementation, registration, binding or game version changes", () => {
  const manual = generateOperationManual({
    packageId: PACKAGE_ID,
    assetId: "base-manual-place-cell",
    domainId: "manual-domain",
    authority: "unknown",
    descriptor: descriptor(),
  });
  assert.equal(operationManualFreshness(manual, descriptor()), "current");
  assert.equal(
    operationManualFreshness(
      manual,
      descriptor({ identity: { ...descriptor().identity, implementationVersion: "1.3.0" } })
    ),
    "stale"
  );
  assert.equal(
    operationManualFreshness(
      manual,
      descriptor({
        identity: { ...descriptor().identity, providerRegistrationRevision: "reg-rev-8" },
      })
    ),
    "stale"
  );
  assert.equal(
    operationManualFreshness(
      manual,
      descriptor({ identity: { ...descriptor().identity, bindingKey: "other.binding" } })
    ),
    "stale"
  );
  assert.equal(operationManualFreshness(manual, descriptor({ gameVersion: "1.21" })), "stale");
  // A semantic descriptor edit without a version bump is still stale.
  assert.equal(
    operationManualFreshness(manual, descriptor({ purpose: "changed purpose" })),
    "stale"
  );
  assert.equal(
    operationManualFreshness(
      manual,
      descriptor({
        inputs: [
          {
            name: "cell",
            type: "string",
            required: true,
            constraints: "changed constraints",
          },
        ],
      })
    ),
    "stale"
  );
});

test("identity encoding prevents canonical and revision collisions", () => {
  const base = descriptor();
  const first = generateOperationManual({
    packageId: PACKAGE_ID,
    assetId: "first",
    domainId: "manual-domain",
    authority: "unknown",
    descriptor: descriptor({
      identity: { ...base.identity, registrationId: "a/b", implementationId: "c" },
    }),
  });
  const second = generateOperationManual({
    packageId: PACKAGE_ID,
    assetId: "second",
    domainId: "manual-domain",
    authority: "unknown",
    descriptor: descriptor({
      identity: { ...base.identity, registrationId: "a", implementationId: "b/c" },
    }),
  });
  assert.notEqual(first.canonicalId, second.canonicalId);

  const revisionA = operationManualSourceRevision(
    descriptor({
      identity: { ...base.identity, bindingKey: "b@1", implementationVersion: "1" },
    })
  );
  const revisionB = operationManualSourceRevision(
    descriptor({
      identity: { ...base.identity, bindingKey: "b", implementationVersion: "1@1" },
    })
  );
  assert.notEqual(revisionA, revisionB);
});

test("authority and verification come from the catalog, not the generator", () => {
  const manual = generateOperationManual({
    packageId: PACKAGE_ID,
    assetId: "base-manual-catalog-metadata",
    domainId: "manual-domain",
    authority: "community",
    verification: "disputed",
    descriptor: descriptor(),
  });
  assert.equal(manual.declaration.authority, "community");
  assert.equal(manual.declaration.verification, "disputed");
  assert.deepEqual(manual.declaration.applicability, {
    gameVersion: "1.20.1",
    edition: "java",
  });

  const plan = createKnowledgeAssetPlan({
    packageId: PACKAGE_ID,
    sourceProviderId: "consumer.knowledge",
    fetchedAt: 1,
    domains: [{ domainId: "manual-domain", authority: "community" }],
    assets: [{ ...manual.declaration, content: manual.markdown }],
  });
  assert.deepEqual(plan.entries[0].input.applicability, {
    gameVersion: "1.20.1",
    edition: "java",
  });
  assert.equal(plan.entries[0].input.verification, "disputed");
  assert.equal(plan.entries[0].input.source.authority, "community");
});
