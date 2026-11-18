import assert from "node:assert/strict";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { preflightPackage, type DiagnosticCode } from "../examples/consumer/preflight.ts";
import {
  copyFixture,
  expectFailure,
  fixtureInput,
  readManifest,
  rewriteIntegrity,
  writeManifest,
} from "./fixtures/preflight-harness.ts";

const CONTRACT_PATH = "contracts/echo.contract.json";
const BASE_PATH = "skills/base/echo.skill.json";
const EVENT_PATH = "events/notice.schema.json";

async function fixture(t: TestContext): Promise<string> {
  const root = await copyFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function writeJson(root: string, relative: string, value: unknown): Promise<void> {
  await writeFile(join(root, relative), `${JSON.stringify(value)}\n`);
}

async function mutateBase(
  root: string,
  mutate: (declaration: Record<string, unknown>) => void
): Promise<void> {
  const path = join(root, BASE_PATH);
  const declaration = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  mutate(declaration);
  await writeFile(path, `${JSON.stringify(declaration, null, 2)}\n`);
  await rewriteIntegrity(root);
}

async function mutateEvent(
  root: string,
  mutate: (schema: Record<string, unknown>) => void
): Promise<void> {
  const path = join(root, EVENT_PATH);
  const schema = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  mutate(schema);
  await writeFile(path, `${JSON.stringify(schema, null, 2)}\n`);
  await rewriteIntegrity(root);
}

test("unreadable manifests, schemas, and roots return structured diagnostics", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "ludens.game.json"), "{");
  expectFailure(await preflightPackage(await fixtureInput(root)), ["manifest_unreadable"]);

  const schemaRoot = await fixture(t);
  const badSchema = join(schemaRoot, "bad.schema.json");
  await writeFile(badSchema, "{");
  const schemaInput = await fixtureInput(schemaRoot);
  expectFailure(
    await preflightPackage({ ...schemaInput, manifestSchemaPath: badSchema }),
    ["manifest_schema_unreadable"]
  );

  const missingRoot = await fixture(t);
  const missingInput = await fixtureInput(missingRoot);
  expectFailure(
    await preflightPackage({ ...missingInput, assetRoot: join(missingRoot, "missing") }),
    ["asset_missing"]
  );
  expectFailure(
    await preflightPackage({ ...missingInput, manifestPath: "../outside.json" }),
    ["asset_path_invalid"]
  );

  const unexpected = await fixture(t);
  const unexpectedInput = await fixtureInput(unexpected);
  expectFailure(
    await preflightPackage({
      ...unexpectedInput,
      manifestSchemaPath: undefined as unknown as string,
    }),
    ["preflight_internal_error"]
  );
});

test("contract DSL rejects every unsupported shape at the definition layer", async (t) => {
  const ref = { id: "ludens.fixture.echo", version: "1" };
  const validOutput = { type: "object", fields: {} };
  const deepArray = (() => {
    let schema: Record<string, unknown> = { type: "string" };
    for (let index = 0; index < 17; index += 1) schema = { type: "array", items: schema };
    return schema;
  })();
  const manyFields = Object.fromEntries(
    Array.from({ length: 129 }, (_, index) => [`field_${index}`, { type: "string" }])
  );
  const unsafe = JSON.parse(
    '{"ref":{"id":"ludens.fixture.echo","version":"1"},"input":{"type":"object","fields":{"__proto__":{"type":"string"}}},"output":{"type":"object","fields":{}}}'
  ) as unknown;

  const cases: readonly [string, unknown][] = [
    ["non-object", null],
    ["missing ref", { input: validOutput, output: validOutput }],
    ["missing input/output", { ref }],
    ["primitive with extra key", { ref, input: { type: "string", maxItems: 1 }, output: validOutput }],
    ["unsupported key", { ref, input: { type: "string", title: "x" }, output: validOutput }],
    ["unsafe key", unsafe],
    ["array without items", { ref, input: { type: "array" }, output: validOutput }],
    ["invalid maxItems", { ref, input: { type: "array", items: { type: "string" }, maxItems: 0 }, output: validOutput }],
    ["object without fields", { ref, input: { type: "object" }, output: validOutput }],
    ["too many fields", { ref, input: { type: "object", fields: manyFields }, output: validOutput }],
    ["optional not array", { ref, input: { type: "object", fields: {}, optional: "x" }, output: validOutput }],
    ["optional undeclared", { ref, input: { type: "object", fields: {}, optional: ["x"] }, output: validOutput }],
    ["additional not boolean", { ref, input: { type: "object", fields: {}, additional: "yes" }, output: validOutput }],
    ["unsupported type", { ref, input: { type: "enum" }, output: validOutput }],
    ["too deep", { ref, input: deepArray, output: validOutput }],
    ["input not object", { ref, input: "string", output: validOutput }],
    ["array with object key", { ref, input: { type: "array", items: { type: "string" }, fields: {} }, output: validOutput }],
    ["object with array key", { ref, input: { type: "object", fields: {}, items: { type: "string" } }, output: validOutput }],
    ["extra top-level key", { ref, input: validOutput, output: validOutput, extra: true }],
    ["ref with extra key", { ref: { ...ref, extra: true }, input: validOutput, output: validOutput }],
  ];

  for (const [label, definition] of cases) {
    const root = await fixture(t);
    const contractPath = join(root, CONTRACT_PATH);
    if (definition === null) await writeFile(contractPath, "null\n");
    else await writeFile(contractPath, `${JSON.stringify(definition)}\n`);
    await rewriteIntegrity(root);
    const result = await preflightPackage(await fixtureInput(root));
    assert.equal(result.ok, false, `${label} must be rejected`);
    assert.ok(
      result.diagnostics.some((entry) => entry.code === "contract_definition_invalid"),
      `${label}: expected contract_definition_invalid, got ${result.diagnostics.map((entry) => entry.code).join(",")}`
    );
  }

  const unreadableRoot = await fixture(t);
  const unreadableInput = await fixtureInput(unreadableRoot);
  await writeFile(join(unreadableRoot, CONTRACT_PATH), "{");
  await rewriteIntegrity(unreadableRoot);
  expectFailure(await preflightPackage(unreadableInput), ["contract_unreadable"]);
});

test("integrity entries are checked even when not referenced by the manifest", async (t) => {
  const root = await fixture(t);
  const manifest = await readManifest(root);
  manifest.integrity.files.push({ path: "knowledge//echo.md", sha256: "sha256:" + "0".repeat(64), bytes: 1 });
  await writeManifest(root, manifest);
  expectFailure(await preflightPackage(await fixtureInput(root)), ["asset_path_invalid"]);

  const missingRoot = await fixture(t);
  const missing = await readManifest(missingRoot);
  missing.integrity.files.push({ path: "knowledge/missing.md", sha256: "sha256:" + "0".repeat(64), bytes: 1 });
  await writeManifest(missingRoot, missing);
  expectFailure(await preflightPackage(await fixtureInput(missingRoot)), ["asset_missing"]);
});

test("installed contract snapshots cannot contain conflicting duplicates", async (t) => {
  const root = await fixture(t);
  const input = await fixtureInput(root);
  const original = input.installedContracts?.[0];
  assert.ok(original);
  const conflict = {
    ...original,
    definition: {
      ref: { id: "ludens.fixture.echo", version: "1" },
      input: { type: "object", fields: { extra: { type: "string" } } },
      output: { type: "object", fields: {} },
    },
    source: "installed:other",
  };
  expectFailure(
    await preflightPackage({ ...input, installedContracts: [original, conflict] }),
    ["contract_duplicate"]
  );
});

test("knowledge canonicalId must stay inside the package namespace", async (t) => {
  const root = await fixture(t);
  const manifest = await readManifest(root);
  manifest.assets.knowledge[0]!.canonicalId = "package:other/knowledge";
  await writeManifest(root, manifest);
  expectFailure(await preflightPackage(await fixtureInput(root)), ["knowledge_canonical_id_invalid"]);
});

test("Base declarations reject invalid shape, missing parts, and unsupported references", async (t) => {
  const invalidCases: readonly [string, (declaration: Record<string, unknown>) => void, DiagnosticCode][] = [
    ["providerRegistrationRevision", (declaration) => {
      declaration.providerRegistrationRevision = "sha256:forbidden";
    }, "base_declaration_invalid"],
    ["skillId mismatch", (declaration) => {
      (declaration.definition as Record<string, unknown>).skillId = "fixture.other";
    }, "base_manifest_mismatch"],
    ["missing description", (declaration) => {
      delete (declaration.definition as Record<string, unknown>).description;
    }, "base_manifest_mismatch"],
    ["invalid game version requirement", (declaration) => {
      (declaration.definition as Record<string, unknown>).gameVersionRequirement = {
        type: "range",
        scheme: "minecraft-java",
        value: "1.20.1",
      };
    }, "base_game_version_incompatible"],
    ["missing input contract", (declaration) => {
      delete (declaration.definition as Record<string, unknown>).inputContract;
    }, "base_declaration_invalid"],
    ["missing execution", (declaration) => {
      delete (declaration.definition as Record<string, unknown>).execution;
    }, "base_declaration_invalid"],
    ["non-empty dependencyRefs", (declaration) => {
      (declaration.definition as Record<string, unknown>).dependencyRefs = [
        { namespace: "minecraft.fixture", skillId: "x", version: "1", contentHash: "sha256:x" },
      ];
    }, "base_declaration_invalid"],
    ["missing bindingKey", (declaration) => {
      delete (declaration.implementation as Record<string, unknown>).bindingKey;
    }, "base_manifest_mismatch"],
  ];

  for (const [label, mutate, expected] of invalidCases) {
    const root = await fixture(t);
    await mutateBase(root, mutate);
    const result = await preflightPackage(await fixtureInput(root));
    assert.equal(result.ok, false, `${label} must be rejected`);
    assert.ok(
      result.diagnostics.some((entry) => entry.code === expected),
      `${label}: expected ${expected}, got ${result.diagnostics.map((entry) => entry.code).join(",")}`
    );
  }

  const jsonRoot = await fixture(t);
  await writeFile(join(jsonRoot, BASE_PATH), "{");
  await rewriteIntegrity(jsonRoot);
  expectFailure(await preflightPackage(await fixtureInput(jsonRoot)), ["base_declaration_invalid"]);

  const shapeRoot = await fixture(t);
  await writeFile(join(shapeRoot, BASE_PATH), "{}\n");
  await rewriteIntegrity(shapeRoot);
  expectFailure(await preflightPackage(await fixtureInput(shapeRoot)), ["base_declaration_invalid"]);
});

test("a one_of game version requirement is accepted only when fully contained", async (t) => {
  const root = await fixture(t);
  const manifest = await readManifest(root);
  manifest.game = {
    gameId: "minecraft",
    supportedVersions: { type: "one_of", scheme: "minecraft-java", values: ["1.20.1", "1.20.2"] },
  };
  await writeManifest(root, manifest);
  await rewriteIntegrity(root);

  const result = await preflightPackage(await fixtureInput(root));
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));

  await mutateBase(root, (declaration) => {
    (declaration.definition as Record<string, unknown>).gameVersionRequirement = {
      type: "one_of",
      scheme: "minecraft-java",
      values: ["1.20.1", "1.20.3"],
    };
  });
  expectFailure(await preflightPackage(await fixtureInput(root)), ["base_game_version_incompatible"]);
});

test("event schemas reject unreadable, non-object, and non-2020-12 JSON Schema inputs", async (t) => {
  const jsonRoot = await fixture(t);
  await writeFile(join(jsonRoot, EVENT_PATH), "{");
  await rewriteIntegrity(jsonRoot);
  expectFailure(await preflightPackage(await fixtureInput(jsonRoot)), ["event_schema_invalid"]);

  const arrayRoot = await fixture(t);
  await writeJson(arrayRoot, EVENT_PATH, []);
  await rewriteIntegrity(arrayRoot);
  expectFailure(await preflightPackage(await fixtureInput(arrayRoot)), ["event_schema_invalid"]);

  const badSchemaRoot = await fixture(t);
  await mutateEvent(badSchemaRoot, (schema) => {
    schema.type = 123;
  });
  expectFailure(await preflightPackage(await fixtureInput(badSchemaRoot)), ["event_schema_invalid"]);
});

test("installed event contracts deduplicate or conflict", async (t) => {
  const root = await fixture(t);
  const input = await fixtureInput(root);
  const eventSchema = JSON.parse(await readFile(join(root, EVENT_PATH), "utf8")) as unknown;

  const deduped = await preflightPackage({
    ...input,
    installedContracts: [
      ...(input.installedContracts ?? []),
      {
        kind: "event",
        id: "ludens.minecraft.fixture.event.notice",
        version: "1",
        definition: eventSchema,
        source: "installed:event",
      },
    ],
  });
  assert.equal(deduped.ok, true, JSON.stringify(deduped.diagnostics));
  if (deduped.ok) assert.equal(deduped.plan.eventContracts.length, 1);

  expectFailure(
    await preflightPackage({
      ...input,
      installedContracts: [
        ...(input.installedContracts ?? []),
        {
          kind: "event",
          id: "ludens.minecraft.fixture.event.notice",
          version: "1",
          definition: { type: "object", properties: {}, additionalProperties: true },
          source: "installed:event",
        },
      ],
    }),
    ["contract_conflict"]
  );
});

test("builtin matching reports field-specific mismatches and accepts absolute artifacts", async (t) => {
  const root = await fixture(t);
  const input = await fixtureInput(root);
  const approved = input.allowedBuiltins[0]!;

  expectFailure(
    await preflightPackage({
      ...input,
      allowedBuiltins: [
        { ...approved, packageVersion: "9.9.9", adapterId: "other" },
      ],
    }),
    ["builtin_binding_mismatch"]
  );

  const absoluteInside = join(root, "runtime/builtin.js");
  const absoluteResult = await preflightPackage({
    ...input,
    runtimeArtifactPath: absoluteInside,
  });
  assert.equal(absoluteResult.ok, true, JSON.stringify(absoluteResult.diagnostics));

  const outsideArtifact = join(tmpdir(), `ludens-outside-${process.pid}.js`);
  await writeFile(outsideArtifact, "export const outside = true;\n");
  t.after(() => rm(outsideArtifact, { force: true }));
  expectFailure(
    await preflightPackage({ ...input, runtimeArtifactPath: outsideArtifact }),
    ["artifact_outside_root"]
  );
  expectFailure(
    await preflightPackage({ ...input, runtimeArtifactPath: "runtime\\builtin.js" }),
    ["artifact_outside_root"]
  );
  expectFailure(
    await preflightPackage({ ...input, runtimeArtifactPath: "runtime" }),
    ["artifact_missing"]
  );
});

test("dependency one_of requirements resolve against the installed snapshot", async (t) => {
  const root = await fixture(t);
  const manifest = await readManifest(root);
  manifest.dependencies = [
    {
      packageId: "ludens.minecraft.shared",
      version: { type: "one_of", values: ["0.9.0", "1.0.0"] },
    },
  ];
  await writeManifest(root, manifest);
  const result = await preflightPackage(await fixtureInput(root));
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  if (result.ok) assert.deepEqual(result.plan.dependencies, [{ packageId: "ludens.minecraft.shared", version: "1.0.0" }]);

  const mismatchRoot = await fixture(t);
  const mismatched = await readManifest(mismatchRoot);
  mismatched.dependencies = [
    {
      packageId: "ludens.minecraft.shared",
      version: { type: "one_of", values: ["0.9.0"] },
    },
  ];
  await writeManifest(mismatchRoot, mismatched);
  expectFailure(await preflightPackage(await fixtureInput(mismatchRoot)), ["dependency_version_mismatch"]);
});

test("a missing schema file is reported as a schema failure, not a crash", async (t) => {
  const root = await fixture(t);
  const input = await fixtureInput(root);
  expectFailure(
    await preflightPackage({ ...input, manifestSchemaPath: join(root, "missing.schema.json") }),
    ["manifest_schema_unreadable"]
  );
});


test("schema nodes reject dangerous keys and accept non-empty fields", async (t) => {
  const unsafeRoot = await fixture(t);
  const raw = `{"ref":{"id":"ludens.fixture.echo","version":"1"},"input":{"type":"object","fields":{},"__proto__":{"type":"string"}},"output":{"type":"object","fields":{}}}`;
  await writeFile(join(unsafeRoot, CONTRACT_PATH), `${raw}\n`);
  await rewriteIntegrity(unsafeRoot);
  expectFailure(await preflightPackage(await fixtureInput(unsafeRoot)), ["contract_definition_invalid"]);

  const fieldRoot = await fixture(t);
  await writeJson(fieldRoot, CONTRACT_PATH, {
    ref: { id: "ludens.fixture.echo", version: "1" },
    input: { type: "object", fields: { value: { type: "string" } }, optional: ["value"], additional: false },
    output: { type: "object", fields: {} },
  });
  await rewriteIntegrity(fieldRoot);
  const result = await preflightPackage(await fixtureInput(fieldRoot));
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
});

test("multiple domains, contracts, knowledge assets, and observation schemas produce a sorted plan", async (t) => {
  const root = await fixture(t);
  await cp(join(root, EVENT_PATH), join(root, "observation.shape.schema.json"));
  const manifest = await readManifest(root);
  manifest.assets.observationContracts = [
    {
      id: "ludens.minecraft.fixture.observation.shape",
      version: "1",
      path: "observation.shape.schema.json",
    },
  ];
  manifest.assets.contracts.push({
    id: "ludens.fixture.echo2",
    version: "1",
    path: "contracts/echo2.contract.json",
  });
  await writeFile(
    join(root, "contracts/echo2.contract.json"),
    '{"ref":{"id":"ludens.fixture.echo2","version":"1"},"input":{"type":"object","fields":{}},"output":{"type":"object","fields":{}}}\n'
  );
  manifest.assets.knowledgeDomains.push({
    domainId: "minecraft.fixture.extra",
    authority: "community",
  });
  manifest.assets.knowledge.push({
    assetId: "fixture-note-2",
    domainId: "minecraft.fixture.extra",
    path: "knowledge/echo.md",
    mediaType: "text/markdown",
    authority: "community",
    applicability: { gameVersion: "1.20.1" },
  });
  await writeManifest(root, manifest);
  await rewriteIntegrity(root);

  const result = await preflightPackage(await fixtureInput(root));
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  if (!result.ok) return;
  assert.equal(result.plan.knowledgeDomains.length, 2);
  assert.equal(result.plan.knowledge.length, 2);
  assert.equal(result.plan.contracts.length, 2);
  assert.equal(result.plan.observationContracts.length, 1);
  assert.deepEqual(
    result.plan.knowledgeDomains.map((domain) => (domain as { domainId: string }).domainId),
    ["minecraft.fixture.extra", "minecraft.fixture.mechanics"]
  );
  assert.ok(result.plan.steps.some((step) => step.kind === "observationContract"));
  assert.ok(result.plan.steps.some((step) => step.kind === "eventContract"));
});

test("digest normalization, duplicate contracts, and shared dependency graphs", async (t) => {
  const digestRoot = await fixture(t);
  const digestInput = await fixtureInput(digestRoot);
  const unprefixed = await preflightPackage({
    ...digestInput,
    allowedBuiltins: [
      {
        ...digestInput.allowedBuiltins[0]!,
        artifactSha256: digestInput.allowedBuiltins[0]!.artifactSha256.replace("sha256:", ""),
      },
    ],
  });
  assert.equal(unprefixed.ok, true, JSON.stringify(unprefixed.diagnostics));

  const missingContractRoot = await fixture(t);
  const missingContract = await readManifest(missingContractRoot);
  missingContract.assets.contracts.push({
    id: "ludens.fixture.missing",
    version: "1",
    path: "contracts/missing.contract.json",
  });
  await writeManifest(missingContractRoot, missingContract);
  expectFailure(await preflightPackage(await fixtureInput(missingContractRoot)), ["asset_missing"]);

  const duplicateRoot = await fixture(t);
  const duplicate = await readManifest(duplicateRoot);
  duplicate.assets.contracts.push(structuredClone(duplicate.assets.contracts[0]!));
  await writeManifest(duplicateRoot, duplicate);
  const duplicateResult = await preflightPackage(await fixtureInput(duplicateRoot));
  assert.equal(duplicateResult.ok, true, JSON.stringify(duplicateResult.diagnostics));
  if (duplicateResult.ok) assert.equal(duplicateResult.plan.contracts.length, 1);

  const graphRoot = await fixture(t);
  const graph = await preflightPackage({
    ...(await fixtureInput(graphRoot)),
    installedPackages: [
      {
        packageId: "ludens.minecraft.shared",
        version: "1.0.0",
        dependencies: [{ packageId: "ludens.minecraft.leaf", version: { type: "exact", value: "1.0.0" } }],
      },
      { packageId: "ludens.minecraft.leaf", version: "1.0.0", dependencies: [] },
    ],
  });
  assert.equal(graph.ok, true, JSON.stringify(graph.diagnostics));
});

test("requirement and ContractRef shape branches", async (t) => {
  const kindRoot = await fixture(t);
  await mutateBase(kindRoot, (declaration) => {
    (declaration.definition as Record<string, unknown>).kind = "derived";
  });
  expectFailure(await preflightPackage(await fixtureInput(kindRoot)), ["base_namespace_mismatch"]);

  const requirementCases: readonly unknown[] = [
    { type: "exact", scheme: "minecraft-java", value: 1 },
    { type: "one_of", scheme: "minecraft-java", values: [] },
    { type: "one_of", scheme: "minecraft-java", values: [1] },
    { scheme: "minecraft-java" },
  ];
  for (const requirement of requirementCases) {
    const root = await fixture(t);
    await mutateBase(root, (declaration) => {
      (declaration.definition as Record<string, unknown>).gameVersionRequirement = requirement;
    });
    expectFailure(await preflightPackage(await fixtureInput(root)), ["base_game_version_incompatible"]);
  }

  const refRoot = await fixture(t);
  await mutateBase(refRoot, (declaration) => {
    (declaration.definition as Record<string, unknown>).inputContract = { id: "", version: "1" };
  });
  expectFailure(await preflightPackage(await fixtureInput(refRoot)), ["base_declaration_invalid"]);
});

test("event schemas without $schema and unreadable runtime directories", async (t) => {
  const noSchemaRoot = await fixture(t);
  await mutateEvent(noSchemaRoot, (schema) => {
    delete schema.$schema;
  });
  const noSchema = await preflightPackage(await fixtureInput(noSchemaRoot));
  assert.equal(noSchema.ok, true, JSON.stringify(noSchema.diagnostics));

  const directoryRoot = await fixture(t);
  const directoryResult = await preflightPackage({
    ...(await fixtureInput(directoryRoot)),
    runtimeArtifactPath: "runtime",
  });
  assert.equal(directoryResult.ok, false);
  assert.ok(
    directoryResult.diagnostics.some(
      (entry) => entry.code === "artifact_missing" && entry.message.includes("unreadable")
    ),
    JSON.stringify(directoryResult.diagnostics)
  );
});

test("unreadable asset files and missing Base/event declarations", async (t) => {
  const directoryRoot = await fixture(t);
  const directory = await readManifest(directoryRoot);
  directory.integrity.files.push({ path: "knowledge", sha256: "sha256:" + "0".repeat(64), bytes: 0 });
  await writeManifest(directoryRoot, directory);
  const directoryResult = await preflightPackage(await fixtureInput(directoryRoot));
  assert.equal(directoryResult.ok, false);
  assert.ok(
    directoryResult.diagnostics.some(
      (entry) => entry.code === "asset_missing" && entry.message.includes("unreadable")
    ),
    JSON.stringify(directoryResult.diagnostics)
  );

  const missingBaseRoot = await fixture(t);
  const missingBase = await readManifest(missingBaseRoot);
  missingBase.assets.skills.base.push({
    path: "skills/base/missing.skill.json",
    skillId: "fixture.missing",
    version: "1.0.0",
    bindingKey: "minecraft-fixture/base/missing",
    implementationId: "minecraft.base.missing",
    implementationVersion: "1.0.0",
  });
  await writeManifest(missingBaseRoot, missingBase);
  expectFailure(await preflightPackage(await fixtureInput(missingBaseRoot)), ["asset_missing"]);

  const missingEventRoot = await fixture(t);
  const missingEvent = await readManifest(missingEventRoot);
  missingEvent.assets.eventContracts.push({
    id: "ludens.minecraft.fixture.event.missing",
    version: "1",
    path: "events/missing.schema.json",
  });
  await writeManifest(missingEventRoot, missingEvent);
  expectFailure(await preflightPackage(await fixtureInput(missingEventRoot)), ["asset_missing"]);
});

test("Base requirement scheme and ContractRef version are validated", async (t) => {
  const schemeRoot = await fixture(t);
  await mutateBase(schemeRoot, (declaration) => {
    (declaration.definition as Record<string, unknown>).gameVersionRequirement = {
      type: "exact",
      scheme: "other-scheme",
      value: "1.20.1",
    };
  });
  expectFailure(await preflightPackage(await fixtureInput(schemeRoot)), ["base_game_version_incompatible"]);

  const versionRefRoot = await fixture(t);
  await mutateBase(versionRefRoot, (declaration) => {
    (declaration.definition as Record<string, unknown>).outputContract = { id: "ludens.fixture.echo", version: "" };
  });
  expectFailure(await preflightPackage(await fixtureInput(versionRefRoot)), ["base_declaration_invalid"]);
});

test("multiple Base and schema contract entries exercise stable ordering", async (t) => {
  const root = await fixture(t);
  const base = JSON.parse(await readFile(join(root, BASE_PATH), "utf8")) as {
    definition: { skillId: string; execution: { contract: { id: string } } };
    implementation: { bindingKey: string; implementationId: string };
  };
  base.definition.skillId = "fixture.echo2";
  base.definition.execution.contract.id = "ludens.minecraft.fixture.contract.base.echo2";
  base.implementation.bindingKey = "minecraft-fixture/base/echo2";
  base.implementation.implementationId = "minecraft.base.echo2";
  await writeFile(join(root, "skills/base/echo2.skill.json"), `${JSON.stringify(base, null, 2)}\n`);
  await writeFile(
    join(root, "contracts/echo2.contract.json"),
    '{"ref":{"id":"ludens.fixture.echo2","version":"1"},"input":{"type":"object","fields":{}},"output":{"type":"object","fields":{}}}\n'
  );
  await cp(join(root, EVENT_PATH), join(root, "events/notice2.schema.json"));
  await cp(join(root, EVENT_PATH), join(root, "observation/notice.schema.json"));

  const manifest = await readManifest(root);
  manifest.assets.skills.base.push({
    path: "skills/base/echo2.skill.json",
    skillId: "fixture.echo2",
    version: "1.0.0",
    bindingKey: "minecraft-fixture/base/echo2",
    implementationId: "minecraft.base.echo2",
    implementationVersion: "1.0.0",
  });
  manifest.assets.eventContracts.push({
    id: "ludens.minecraft.fixture.event.notice2",
    version: "1",
    path: "events/notice2.schema.json",
  });
  manifest.assets.observationContracts.push(
    {
      id: "ludens.minecraft.fixture.observation.one",
      version: "1",
      path: "observation/notice.schema.json",
    },
    {
      id: "ludens.minecraft.fixture.observation.two",
      version: "1",
      path: "observation/notice.schema.json",
    }
  );
  await writeManifest(root, manifest);
  await rewriteIntegrity(root);

  const result = await preflightPackage(await fixtureInput(root));
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  if (!result.ok) return;
  assert.equal(result.plan.skills.base.length, 2);
  assert.equal(result.plan.eventContracts.length, 2);
  assert.equal(result.plan.observationContracts.length, 2);
  assert.deepEqual(
    result.plan.skills.base.map((skill) => skill.skillId),
    ["fixture.echo", "fixture.echo2"]
  );
});

test("the alternate self-hash path is rejected", async (t) => {
  const root = await fixture(t);
  const manifest = await readManifest(root);
  manifest.integrity.files.push({
    path: "assets/ludens.game.json",
    sha256: "sha256:" + "0".repeat(64),
    bytes: 0,
  });
  await writeManifest(root, manifest);
  expectFailure(await preflightPackage(await fixtureInput(root)), ["manifest_self_hash"]);
});

test("multiple dependencies are sorted by package id", async (t) => {
  const root = await fixture(t);
  const manifest = await readManifest(root);
  manifest.dependencies.push({
    packageId: "ludens.minecraft.alpha",
    version: { type: "exact", value: "1.0.0" },
  });
  await writeManifest(root, manifest);
  const result = await preflightPackage({
    ...(await fixtureInput(root)),
    installedPackages: [
      { packageId: "ludens.minecraft.shared", version: "1.0.0", dependencies: [] },
      { packageId: "ludens.minecraft.alpha", version: "1.0.0", dependencies: [] },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  if (result.ok) {
    assert.deepEqual(result.plan.dependencies.map((entry) => entry.packageId), [
      "ludens.minecraft.alpha",
      "ludens.minecraft.shared",
    ]);
  }
});

test("the package game version scheme must be the supported scheme", async (t) => {
  const root = await fixture(t);
  const manifest = await readManifest(root);
  manifest.game.supportedVersions = { type: "exact", scheme: "made-up-scheme", value: "1.20.1" };
  await writeManifest(root, manifest);
  expectFailure(await preflightPackage(await fixtureInput(root)), ["unsupported_version_scheme"]);
});
