/**
 * E1: the B11 manual generator consumes only the trusted Base catalog
 * projection: exact registration identity, L3 contracts and adapter semantics.
 */

import assert from "node:assert/strict";
import test from "node:test";

import type { ContractDefinition } from "@ludensagent/capabilities/validation/contracts";

import {
  createMinecraftBaseContractResolver,
  planMinecraftBaseBindings,
  planMinecraftBaseManuals,
  projectMinecraftBaseManualDescriptor,
  type MinecraftBaseBinding,
  type MinecraftBaseManualErrorCode,
} from "../src/base/index.ts";
import type { KnowledgeDomainDeclaration } from "../src/knowledge/index.ts";
import { operationManualFreshness } from "../src/knowledge/index.ts";
import {
  BASE_PROVIDER_ID,
  planningTemplates,
  readBaseAssets,
  registrationFor,
} from "./fixtures/base-assets.ts";

const DOMAIN: KnowledgeDomainDeclaration = {
  domainId: "minecraft-java-1.20.1-operations",
  title: "Minecraft Base operation manuals",
  description: "Generated descriptions of the adapter's registered Base Skills.",
  authority: "official",
};
const EFFECT_BUDGET = "block:edit ≤ 64 and item:<item> ≤ 16 per binding";
const ASSET_IDS = [
  "manual-block-mine",
  "manual-block-place",
  "manual-move-step",
] as const;

async function setup(): Promise<{
  bindings: readonly MinecraftBaseBinding[];
  contracts: Map<string, ContractDefinition>;
}> {
  const assets = await readBaseAssets();
  const templates = planningTemplates();
  const bindings = planMinecraftBaseBindings({
    providerId: BASE_PROVIDER_ID,
    declarations: assets.declarations,
    registrations: assets.declarations.map((declaration) =>
      registrationFor(declaration)
    ),
    templates,
  });
  const resolver = createMinecraftBaseContractResolver(assets.contractValues);
  const contracts = new Map<string, ContractDefinition>();
  for (const declaration of assets.declarations) {
    for (const ref of [
      declaration.definition.inputContract,
      declaration.definition.outputContract,
    ]) {
      const definition = await resolver.resolve(ref);
      assert.ok(definition, `missing ${ref.id}@${ref.version}`);
      contracts.set(`${ref.id}@${ref.version}`, definition);
    }
  }
  return { bindings, contracts };
}

function plan(
  bindings: readonly MinecraftBaseBinding[],
  contracts: Map<string, ContractDefinition>,
  authority: "official" | "community" | "unknown" = "official"
) {
  return planMinecraftBaseManuals({
    packageId: "ludens.minecraft.java",
    domain: DOMAIN,
    authority,
    ...(authority === "official" ? { verification: "unverified" as const } : {}),
    effectBudget: EFFECT_BUDGET,
    contracts,
    entries: bindings.map((binding) => ({
      assetId: `manual-${binding.declaration.definition.skillId.replaceAll(".", "-")}`,
      binding,
    })),
  });
}

function assertCode(code: MinecraftBaseManualErrorCode) {
  return (error: unknown) => (error as { code?: string }).code === code;
}

test("manuals derive purpose, inputs, effects, evidence and identity from real sources", async () => {
  const { bindings, contracts } = await setup();
  const result = plan(bindings, contracts);

  assert.equal(result.manuals.length, 54);
  assert.deepEqual(result.deferred, []);
  assert.deepEqual(result.domain, DOMAIN);

  const chat = result.manuals.find((manual) => manual.assetId === "manual-chat-send");
  assert.ok(chat);
  assert.match(chat.markdown, /1–256 Unicode code points after trimming/);
  assert.match(chat.markdown, /chat\.send/);
  assert.match(chat.markdown, /2,500 ms/);
  assert.match(chat.markdown, /15,000 ms/);
  assert.match(chat.markdown, /Dispatch does not confirm that the server accepted the message/);

  const mine = result.manuals.find(
    (manual) => manual.assetId === "manual-block-mine"
  );
  assert.ok(mine);
  const binding = bindings.find(
    (candidate) => candidate.declaration.definition.skillId === "block.mine"
  )!;
  const declaration = binding.declaration;
  assert.ok(mine.markdown.includes(`# ${binding.template.operationName}`));
  assert.ok(mine.markdown.includes("## Purpose"));
  assert.ok(mine.markdown.includes(declaration.definition.description));
  assert.ok(mine.markdown.includes("## Identity"));
  assert.ok(mine.markdown.includes(binding.registration.registrationId));
  assert.ok(
    mine.markdown.includes(
      binding.registration.providerRegistrationRevision
    )
  );
  assert.ok(
    mine.markdown.includes(binding.registration.implementation.bindingKey)
  );
  assert.ok(mine.markdown.includes("position: object {x: number"));
  assert.ok(mine.markdown.includes("| expectedBlock | string | no |"));
  assert.ok(mine.markdown.includes("integer x/y/z"));
  assert.ok(mine.markdown.includes("1–30000 ms"));
  assert.ok(mine.markdown.includes("expectedBlock: string (optional)"));
  assert.ok(mine.markdown.includes("`block:edit`"));
  assert.ok(mine.markdown.includes(`Effect budget: ${EFFECT_BUDGET}`));
  assert.ok(mine.markdown.includes("## Status Semantics"));
  const step = result.manuals.find(
    (candidate) => candidate.assetId === "manual-move-step"
  );
  assert.ok(step);
  assert.ok(step.markdown.includes("0.25–8 blocks"));
  assert.ok(step.markdown.includes("100–5000 ms"));
  assert.ok(mine.markdown.includes("never replayed"));
  assert.ok(
    mine.markdown.includes(
      `${declaration.definition.execution.contract.id}@${declaration.definition.execution.contract.version}`
    )
  );
  assert.equal(mine.declaration.authority, "official");
  assert.equal(mine.declaration.verification, "unverified");
  assert.deepEqual(mine.declaration.applicability, {
    gameVersion: "1.20.1",
    edition: "java",
  });
  assert.match(mine.descriptorDigest, /^[0-9a-f]{64}$/);
});

test("generated trade, interact and toss manuals describe operation evidence boundaries", async (t) => {
  const { bindings, contracts } = await setup();
  const { manuals } = plan(bindings, contracts);
  const cases = [
    {
      assetId: "manual-trade-offer",
      boundaries: [
        /^- only villager and wandering_trader entities expose minecraft:merchant trade windows and offer slots/im,
        /^- piglin bartering has no merchant GUI or offer list/im,
      ],
    },
    {
      assetId: "manual-interact",
      boundaries: [
        /^- .*single entity right-click.*immediate window, leash, or inventory readback/im,
        /^- .*does not wait for delayed world drops.*piglin barter/im,
      ],
    },
    {
      assetId: "manual-item-toss",
      boundaries: [
        /^- .*dropped item entity.*inventory readback confirms the decrease in the specified slot.*the ground entity itself is unverified/im,
      ],
    },
  ];
  for (const { assetId, boundaries } of cases) {
    await t.test(assetId, () => {
      const manual = manuals.find((entry) => entry.assetId === assetId);
      assert.ok(manual, assetId);
      for (const boundary of boundaries) assert.match(manual.markdown, boundary);
    });
  }
});

test("freshness covers identity and semantic edits, including version-less ones", async () => {
  const { bindings, contracts } = await setup();
  const result = plan(bindings, contracts);
  const mine = result.manuals.find(
    (manual) => manual.assetId === "manual-block-mine"
  )!;
  const entry = result.entries.find(
    (candidate) => candidate.status === "available" && candidate.assetId === "manual-block-mine"
  );
  assert.ok(entry && entry.status === "available");
  const descriptor = entry.descriptor;

  assert.equal(operationManualFreshness(mine, descriptor), "current");

  const edited = {
    ...descriptor,
    preconditions: [...descriptor.preconditions, "a new precondition"],
  };
  assert.equal(operationManualFreshness(mine, edited), "stale");

  const rebound = {
    ...descriptor,
    identity: {
      ...descriptor.identity,
      providerRegistrationRevision: "sha256:changed",
    },
  };
  assert.equal(operationManualFreshness(mine, rebound), "stale");

  const projected = projectMinecraftBaseManualDescriptor({
    binding: bindings[0]!,
    contracts,
    effectBudget: EFFECT_BUDGET,
  });
  assert.deepEqual(projected.identity, {
    registrationId: bindings[0]!.registration.registrationId,
    providerRegistrationRevision:
      bindings[0]!.registration.providerRegistrationRevision,
    bindingKey: bindings[0]!.registration.implementation.bindingKey,
    implementationId: bindings[0]!.registration.implementation.implementationId,
    implementationVersion:
      bindings[0]!.registration.implementation.implementationVersion,
  });
});

test("the trusted catalog supplies authority; the generator has no default", async () => {
  const { bindings, contracts } = await setup();
  const unknown = plan(bindings, contracts, "unknown");
  assert.equal(unknown.manuals[0]!.declaration.authority, "unknown");
  assert.equal(unknown.manuals[0]!.declaration.verification, undefined);

  const official = plan(bindings, contracts, "official");
  assert.equal(official.manuals[0]!.declaration.authority, "official");
});

test("contract shape drives inputs/outputs and non-object inputs fail closed", async () => {
  const { bindings, contracts } = await setup();
  const mine = bindings[0]!;
  const inputRef = mine.declaration.definition.inputContract;
  const outputRef = mine.declaration.definition.outputContract;
  const inputKey = `${inputRef.id}@${inputRef.version}`;
  const outputKey = `${outputRef.id}@${outputRef.version}`;

  const nonObject = new Map(contracts);
  nonObject.set(inputKey, {
    ref: inputRef,
    input: { type: "string" },
    output: { type: "null" },
  });
  assert.throws(
    () =>
      planMinecraftBaseManuals({
        packageId: "ludens.minecraft.java",
        domain: DOMAIN,
        authority: "official",
        contracts: nonObject,
        entries: [{ assetId: "non-object", binding: mine }],
      }),
    assertCode("invalid_input_contract")
  );

  const shaped = new Map(contracts);
  shaped.set(inputKey, {
    ref: inputRef,
    input: {
      type: "object",
      fields: {
        positions: {
          type: "array",
          items: { type: "number" },
          maxItems: 8,
        },
        meta: {
          type: "object",
          fields: { a: { type: "string" } },
        },
        label: { type: "string" },
      },
      optional: ["label"],
    },
    output: { type: "null" },
  });
  shaped.set(outputKey, {
    ref: outputRef,
    input: { type: "null" },
    output: {
      type: "object",
      fields: {
        ok: { type: "boolean" },
        values: { type: "array", items: { type: "string" } },
      },
      optional: ["values"],
    },
  });
  const result = planMinecraftBaseManuals({
    packageId: "ludens.minecraft.java",
    domain: DOMAIN,
    authority: "official",
    contracts: shaped,
    entries: [{ assetId: "shaped", binding: mine }],
  });
  const markdown = result.manuals[0]!.markdown;
  assert.ok(markdown.includes("at most 8 items"));
  assert.ok(markdown.includes("| meta | object {a: string} |"));
  assert.ok(markdown.includes("values: array<string> (optional)"));

  const scalarOutput = new Map(shaped);
  scalarOutput.set(outputKey, {
    ref: outputRef,
    input: { type: "null" },
    output: { type: "string" },
  });
  const scalar = planMinecraftBaseManuals({
    packageId: "ludens.minecraft.java",
    domain: DOMAIN,
    authority: "official",
    contracts: scalarOutput,
    entries: [{ assetId: "scalar-output", binding: mine }],
  });
  assert.ok(scalar.manuals[0]!.markdown.includes("Outputs:"));
  assert.ok(scalar.manuals[0]!.markdown.includes("- string"));

  assert.throws(
    () =>
      planMinecraftBaseManuals({
        packageId: "ludens.minecraft.java",
        domain: DOMAIN,
        authority: "official",
        contracts,
        entries: [{ assetId: "", binding: mine }],
      }),
    assertCode("invalid_asset_id")
  );
});

test("missing contracts, duplicate asset ids and non-exact versions fail closed", async () => {
  const { bindings, contracts } = await setup();
  const mine = bindings[0]!;
  const missingKey = `${mine.declaration.definition.outputContract.id}@${mine.declaration.definition.outputContract.version}`;
  const withoutOutput = new Map(contracts);
  withoutOutput.delete(missingKey);
  assert.throws(
    () => plan([mine], withoutOutput),
    assertCode("missing_contract")
  );

  assert.throws(
    () =>
      planMinecraftBaseManuals({
        packageId: "ludens.minecraft.java",
        domain: DOMAIN,
        authority: "official",
        contracts,
        entries: [
          { assetId: "same", binding: mine },
          { assetId: "same", binding: bindings[1]! },
        ],
      }),
    assertCode("duplicate_asset_id")
  );

  const oneOf = {
    ...mine.declaration,
    definition: {
      ...mine.declaration.definition,
      gameVersionRequirement: {
        type: "one_of" as const,
        scheme: "minecraft-java",
        values: ["1.20.1"],
      },
    },
  };
  const oneOfBinding = planMinecraftBaseBindings({
    providerId: BASE_PROVIDER_ID,
    declarations: [oneOf],
    registrations: [registrationFor(oneOf)],
    templates: planningTemplates(),
  })[0]!;
  assert.throws(
    () =>
      planMinecraftBaseManuals({
        packageId: "ludens.minecraft.java",
        domain: DOMAIN,
        authority: "official",
        contracts,
        entries: [{ assetId: "one-of", binding: oneOfBinding }],
      }),
    assertCode("game_version_not_exact")
  );
});
