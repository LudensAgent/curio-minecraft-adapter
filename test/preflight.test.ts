import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  preflightPackage,
  type PreflightInput,
} from "../examples/consumer/preflight.ts";
import { minecraftAdapterManifest } from "../src/index.ts";
import {
  copyFixture,
  digest,
  exists,
  SHARED_PACKAGE,
  expectFailure,
  fixtureInput,
  fixtureRoot,
  readManifest,
  repoRoot,
  rewriteIntegrity,
  schemaPath,
  writeManifest,
} from "./fixtures/preflight-harness.ts";

test("production knowledge package produces a valid install plan", async () => {
  // The framework loader reads the manifest at packageRoot; preflight also
  // requires the runtime artifact inside the same asset root. This test
  // stages that preflight layout (assets + a runtime entry) rather than the
  // packaged tarball, whose dist/ entry sits outside assets/.
  const root = await mkdtemp(join(tmpdir(), "preflight-production-"));
  try {
    await cp(join(repoRoot, "assets"), root, { recursive: true });
    const runtimePath = join(root, "runtime.js");
    await cp(join(repoRoot, "src/index.ts"), runtimePath);
    const input: PreflightInput = {
      assetRoot: root,
      manifestPath: "ludens.game.json",
      manifestSchemaPath: schemaPath,
      coreView: minecraftAdapterManifest,
      allowedBuiltins: [
        {
          moduleId: "@ludens/minecraft-adapter",
          packageId: "ludens.minecraft.java",
          packageVersion: "0.1.0",
          adapterId: "minecraft-mineflayer",
          runtimeVersion: "0.1.0",
          artifactSha256: await digest(runtimePath),
        },
      ],
      runtimeArtifactPath: "runtime.js",
      installedPackages: [],
      installedContracts: [],
    };
  const result = await preflightPackage(input);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  if (!result.ok) return;
  assert.deepEqual(result.plan.dependencies, []);
  assert.equal(result.plan.contracts.length, 6);
  assert.equal(
    result.plan.contracts.every((contract) => contract.kind === "contract"),
    true
  );
  assert.equal(result.plan.knowledge.length, 34);
  assert.equal(
    result.plan.knowledge.every(
      (entry) =>
        entry.domainId === "minecraft-java-1.20.1" &&
        entry.path.startsWith("knowledge/minecraft-java-1.20.1/")
    ),
    true
  );
  assert.deepEqual(
    result.plan.skills.base.map((skill) => ({
      skillId: skill.skillId,
      version: skill.version,
      bindingKey: skill.bindingKey,
      implementationId: skill.implementationId,
      implementationVersion: skill.implementationVersion,
    })),
    [
      {
        skillId: "block.mine",
        version: "1.0.0",
        bindingKey: "minecraft-mineflayer/base/dig_block",
        implementationId: "minecraft.base.dig_block",
        implementationVersion: "1.0.0",
      },
      {
        skillId: "block.place",
        version: "1.0.0",
        bindingKey: "minecraft-mineflayer/base/place_block",
        implementationId: "minecraft.base.place_block",
        implementationVersion: "1.0.0",
      },
      {
        skillId: "move.step",
        version: "1.0.0",
        bindingKey: "minecraft-mineflayer/base/step",
        implementationId: "minecraft.base.step",
        implementationVersion: "1.0.0",
      },
    ]
  );
  assert.deepEqual(result.plan.skills.derived, []);
  assert.deepEqual(result.plan.observationContracts, []);
  assert.equal(result.plan.eventContracts.length, 1);
  assert.equal(
    result.plan.eventContracts[0]?.id,
    "ludens.minecraft.java.contract.player.death"
  );
  assert.equal(result.plan.assets.length, 44);
  assert.equal(result.plan.steps.length, 45);
  assert.deepEqual(
    result.plan.stages.map((stage) => stage.itemCount),
    [34, 3, 1]
  );
  assert.equal(Object.isFrozen(result.plan), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("non-empty fixture produces a deterministic plan with contracts before the Base", async (t) => {
  const root = await copyFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = await fixtureInput(root);

  const first = await preflightPackage(input);
  assert.equal(first.ok, true, JSON.stringify(first.diagnostics));
  if (!first.ok) return;
  const second = await preflightPackage(input);
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.deepEqual(first.plan, second.plan, "same input must produce the same plan");

  assert.equal(first.plan.package.packageId, "ludens.minecraft.fixture");
  assert.equal(first.plan.package.artifactSha256, input.allowedBuiltins[0]?.artifactSha256);
  assert.deepEqual(first.plan.dependencies, [{ packageId: "ludens.minecraft.shared", version: "1.0.0" }]);
  assert.equal(first.plan.contracts.length, 1, "an identical installed contract is deduplicated");
  assert.equal(first.plan.contracts[0]?.source, "package:ludens.minecraft.fixture");
  assert.equal(first.plan.knowledge.length, 1);
  assert.equal(first.plan.skills.base.length, 1);
  assert.equal(first.plan.skills.base[0]?.executionContract.id, "ludens.minecraft.fixture.contract.base.echo");
  assert.equal(first.plan.eventContracts.length, 1);
  assert.equal(first.plan.assets.length, 4);
  assert.equal(Object.isFrozen(first.plan.steps), true);

  const contractStep = first.plan.steps.findIndex((step) => step.kind === "contract");
  const baseStep = first.plan.steps.findIndex((step) => step.kind === "baseSkill");
  assert.ok(contractStep >= 0 && baseStep > contractStep, "contract step must precede the Base step");
  assert.equal(first.plan.steps[0]?.kind, "dependency");
});

test("package version, schema, and three Core identity fields fail separately", async (t) => {
  const root = await copyFixture();
  t.after(() => rm(root, { recursive: true, force: true }));

  const base = await fixtureInput(root);

  const schemaInvalid = structuredClone(base);
  const manifest = await readManifest(root);
  manifest.packageId = "Bad Id";
  await writeManifest(root, manifest);
  expectFailure(await preflightPackage(schemaInvalid), ["manifest_schema_invalid"]);

  const restore = await copyFixture();
  t.after(() => rm(restore, { recursive: true, force: true }));
  const restored = await fixtureInput(restore);
  for (const field of ["adapterId", "gameId", "extensionVersion"] as const) {
    const view = { ...restored.coreView, [field]: "different" };
    expectFailure(await preflightPackage({ ...restored, coreView: view }), ["identity_conflict"]);
  }
  const mismatched = await readManifest(restore);
  mismatched.adapter.adapterId = "other-adapter";
  await writeManifest(restore, mismatched);
  expectFailure(await preflightPackage(restored), ["identity_conflict"]);
});

test("builtin allowlist, binding, and artifact digest are independent checks", async (t) => {
  const root = await copyFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = await fixtureInput(root);

  expectFailure(await preflightPackage({ ...input, allowedBuiltins: [] }), ["builtin_not_allowed"]);

  const wrongBinding = input.allowedBuiltins.map((entry) => ({ ...entry, packageVersion: "9.9.9" }));
  expectFailure(await preflightPackage({ ...input, allowedBuiltins: wrongBinding }), ["builtin_binding_mismatch"]);

  const wrongDigest = input.allowedBuiltins.map((entry) => ({
    ...entry,
    artifactSha256: "sha256:" + "0".repeat(64),
  }));
  expectFailure(await preflightPackage({ ...input, allowedBuiltins: wrongDigest }), ["artifact_digest_mismatch"]);

  expectFailure(
    await preflightPackage({ ...input, runtimeArtifactPath: "runtime/missing.js" }),
    ["artifact_missing"]
  );
  expectFailure(
    await preflightPackage({ ...input, runtimeArtifactPath: "../outside.js" }),
    ["artifact_outside_root"]
  );
});

test("dependency resolution rejects missing, mismatched, ambiguous, and cyclic inputs", async (t) => {
  const root = await copyFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = await fixtureInput(root);

  expectFailure(await preflightPackage({ ...input, installedPackages: [] }), ["dependency_missing"]);
  expectFailure(
    await preflightPackage({
      ...input,
      installedPackages: [{ ...SHARED_PACKAGE, version: "2.0.0" }],
    }),
    ["dependency_version_mismatch"]
  );
  expectFailure(
    await preflightPackage({ ...input, installedPackages: [SHARED_PACKAGE, SHARED_PACKAGE] }),
    ["dependency_snapshot_ambiguous"]
  );
  expectFailure(
    await preflightPackage({
      ...input,
      installedPackages: [
        {
          ...SHARED_PACKAGE,
          dependencies: [
            { packageId: "ludens.minecraft.fixture", version: { type: "exact" as const, value: "1.0.0" } },
          ],
        },
      ],
    }),
    ["dependency_cycle"]
  );
});

test("transitive dependencies are validated without entering the direct plan", async (t) => {
  const root = await copyFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = await fixtureInput(root);
  const transitive = { packageId: "ludens.minecraft.transitive", version: "1.0.0", dependencies: [] };

  const withRequirement = (packageId: string, version: string) => ({
    packageId,
    version: { type: "exact" as const, value: version },
  });

  expectFailure(
    await preflightPackage({
      ...input,
      installedPackages: [
        {
          ...SHARED_PACKAGE,
          dependencies: [withRequirement(transitive.packageId, "1.0.0")],
        },
      ],
    }),
    ["dependency_missing"]
  );

  expectFailure(
    await preflightPackage({
      ...input,
      installedPackages: [
        {
          ...SHARED_PACKAGE,
          dependencies: [withRequirement(transitive.packageId, "2.0.0")],
        },
        transitive,
      ],
    }),
    ["dependency_version_mismatch"]
  );

  expectFailure(
    await preflightPackage({
      ...input,
      installedPackages: [
        {
          ...SHARED_PACKAGE,
          dependencies: [withRequirement(transitive.packageId, "1.0.0")],
        },
        {
          ...transitive,
          dependencies: [withRequirement("ludens.minecraft.deep", "1.0.0")],
        },
      ],
    }),
    ["dependency_missing"]
  );

  const valid = {
    ...input,
    installedPackages: [
      {
        ...SHARED_PACKAGE,
        dependencies: [withRequirement(transitive.packageId, "1.0.0")],
      },
      transitive,
    ],
  };
  const first = await preflightPackage(valid);
  assert.equal(first.ok, true, JSON.stringify(first.diagnostics));
  if (!first.ok) return;
  assert.deepEqual(first.plan.dependencies, [
    { packageId: "ludens.minecraft.shared", version: "1.0.0" },
  ]);
  const second = await preflightPackage(valid);
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.deepEqual(first.plan, second.plan);
});

test("trusted builtin allowlist resolution is independent of array order", async (t) => {
  const root = await copyFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = await fixtureInput(root);
  const approved = input.allowedBuiltins[0]!;
  const otherDigest = `sha256:${"0".repeat(64)}`;
  const conflicting = { ...approved, artifactSha256: otherDigest };

  const duplicated = await preflightPackage({
    ...input,
    allowedBuiltins: [approved, structuredClone(approved)],
  });
  assert.equal(duplicated.ok, true, JSON.stringify(duplicated.diagnostics));

  const firstOrder = await preflightPackage({
    ...input,
    allowedBuiltins: [conflicting, approved],
  });
  const secondOrder = await preflightPackage({
    ...input,
    allowedBuiltins: [approved, conflicting],
  });
  expectFailure(firstOrder, ["builtin_allowlist_conflict"]);
  assert.deepEqual(firstOrder, secondOrder, "diagnostics must not depend on allowlist order");

  const wrongVersion = { ...approved, packageVersion: "9.9.9", artifactSha256: otherDigest };
  const selected = await preflightPackage({
    ...input,
    allowedBuiltins: [wrongVersion, approved],
  });
  assert.equal(selected.ok, true, JSON.stringify(selected.diagnostics));
  if (!selected.ok) return;
  assert.equal(selected.plan.package.artifactSha256, approved.artifactSha256);

  const wrongAdapter = { ...approved, adapterId: "other-adapter" };
  const wrongPackage = { ...approved, packageId: "ludens.minecraft.other" };
  const mismatchedA = await preflightPackage({
    ...input,
    allowedBuiltins: [wrongAdapter, wrongPackage],
  });
  const mismatchedB = await preflightPackage({
    ...input,
    allowedBuiltins: [wrongPackage, wrongAdapter],
  });
  expectFailure(mismatchedA, ["builtin_binding_mismatch"]);
  assert.deepEqual(mismatchedA, mismatchedB, "mismatch diagnostics must not depend on allowlist order");
});

test("knowledge identities and domains are unique within a package", async (t) => {
  const duplicateAsset = await copyFixture();
  t.after(() => rm(duplicateAsset, { recursive: true, force: true }));
  await cp(join(duplicateAsset, "knowledge/echo.md"), join(duplicateAsset, "knowledge/echo-2.md"));
  const duplicateManifest = await readManifest(duplicateAsset);
  const firstKnowledge = duplicateManifest.assets.knowledge[0]!;
  duplicateManifest.assets.knowledge.push({
    ...structuredClone(firstKnowledge),
    path: "knowledge/echo-2.md",
    canonicalId: undefined,
  });
  await writeManifest(duplicateAsset, duplicateManifest);
  await rewriteIntegrity(duplicateAsset);
  expectFailure(await preflightPackage(await fixtureInput(duplicateAsset)), [
    "knowledge_identity_duplicate",
  ]);

  const canonicalConflict = await copyFixture();
  t.after(() => rm(canonicalConflict, { recursive: true, force: true }));
  await cp(
    join(canonicalConflict, "knowledge/echo.md"),
    join(canonicalConflict, "knowledge/echo-2.md")
  );
  const canonicalManifest = await readManifest(canonicalConflict);
  const canonicalEntry = canonicalManifest.assets.knowledge[0]!;
  canonicalManifest.assets.knowledge.push({
    ...structuredClone(canonicalEntry),
    assetId: "fixture-note-2",
    path: "knowledge/echo-2.md",
    canonicalId: canonicalEntry.canonicalId,
  });
  await writeManifest(canonicalConflict, canonicalManifest);
  await rewriteIntegrity(canonicalConflict);
  expectFailure(await preflightPackage(await fixtureInput(canonicalConflict)), [
    "knowledge_canonical_id_conflict",
  ]);

  const duplicateDomain = await copyFixture();
  t.after(() => rm(duplicateDomain, { recursive: true, force: true }));
  const domainManifest = await readManifest(duplicateDomain);
  domainManifest.assets.knowledgeDomains.push(
    structuredClone(domainManifest.assets.knowledgeDomains[0]!)
  );
  await writeManifest(duplicateDomain, domainManifest);
  expectFailure(await preflightPackage(await fixtureInput(duplicateDomain)), [
    "knowledge_domain_duplicate",
  ]);
});

test("asset paths, integrity coverage, bytes, and digests fail closed", async (t) => {
  const root = await copyFixture();
  t.after(() => rm(root, { recursive: true, force: true }));

  const invalidPathRoot = await copyFixture();
  t.after(() => rm(invalidPathRoot, { recursive: true, force: true }));
  const invalidPathManifest = await readManifest(invalidPathRoot);
  invalidPathManifest.assets.knowledge[0]!.path = "knowledge//echo.md";
  await writeManifest(invalidPathRoot, invalidPathManifest);
  expectFailure(await preflightPackage(await fixtureInput(invalidPathRoot)), ["asset_path_invalid"]);

  const escapeRoot = await copyFixture();
  t.after(() => rm(escapeRoot, { recursive: true, force: true }));
  const outside = await mkdtemp(join(tmpdir(), "ludens-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "secret.md"), "outside asset root\n");
  try {
    await symlink(outside, join(escapeRoot, "knowledge/link"), "junction");
  } catch {
    t.diagnostic("symlink/junction is unavailable; skipping the realpath escape case");
  }
  if (await exists(join(escapeRoot, "knowledge/link/secret.md"))) {
    const escapeManifest = await readManifest(escapeRoot);
    escapeManifest.assets.knowledge[0]!.path = "knowledge/link/secret.md";
    const secret = await readFile(join(escapeRoot, "knowledge/link/secret.md"));
    escapeManifest.integrity.files = escapeManifest.integrity.files.map((entry) =>
      entry.path === "knowledge/echo.md"
        ? {
            path: "knowledge/link/secret.md",
            sha256: `sha256:${createHash("sha256").update(secret).digest("hex")}`,
            bytes: secret.length,
          }
        : entry
    );
    await writeManifest(escapeRoot, escapeManifest);
    expectFailure(await preflightPackage(await fixtureInput(escapeRoot)), ["asset_outside_root"]);
  }

  const missing = await readManifest(root);
  missing.integrity.files = missing.integrity.files.filter((entry) => entry.path !== "knowledge/echo.md");
  await writeManifest(root, missing);
  expectFailure(await preflightPackage(await fixtureInput(root)), ["integrity_missing"]);

  await rewriteIntegrity(root);
  const duplicate = await readManifest(root);
  duplicate.integrity.files.push(structuredClone(duplicate.integrity.files[0]!));
  await writeManifest(root, duplicate);
  expectFailure(await preflightPackage(await fixtureInput(root)), ["integrity_duplicate"]);

  await rewriteIntegrity(root);
  const wrongBytes = await readManifest(root);
  wrongBytes.integrity.files[0]!.bytes += 1;
  await writeManifest(root, wrongBytes);
  expectFailure(await preflightPackage(await fixtureInput(root)), ["integrity_bytes_mismatch"]);

  await rewriteIntegrity(root);
  await writeFile(join(root, "knowledge/echo.md"), "changed without updating the manifest\n");
  expectFailure(await preflightPackage(await fixtureInput(root)), [
    "integrity_bytes_mismatch",
    "integrity_digest_mismatch",
  ]);

  const selfHashRoot = await copyFixture();
  t.after(() => rm(selfHashRoot, { recursive: true, force: true }));
  const selfHash = await readManifest(selfHashRoot);
  const manifestBytes = await readFile(join(selfHashRoot, "ludens.game.json"));
  selfHash.integrity.files.push({
    path: "ludens.game.json",
    sha256: `sha256:${createHash("sha256").update(manifestBytes).digest("hex")}`,
    bytes: manifestBytes.length,
  });
  await writeManifest(selfHashRoot, selfHash);
  expectFailure(await preflightPackage(await fixtureInput(selfHashRoot)), ["manifest_self_hash"]);
});

test("contract refs, conflicts, and Base references are checked at their own layer", async (t) => {
  const root = await copyFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = await fixtureInput(root);

  const conflict = await preflightPackage({
    ...input,
    installedContracts: [
      {
        kind: "contract",
        id: "ludens.fixture.echo",
        version: "1",
        definition: {
          ref: { id: "ludens.fixture.echo", version: "1" },
          input: { type: "object", fields: { extra: { type: "string" } } },
          output: { type: "object", fields: {} },
        },
        source: "installed:other",
      },
    ],
  });
  expectFailure(conflict, ["contract_conflict"]);
  assert.equal(
    conflict.diagnostics.some((entry) => entry.code === "base_contract_missing"),
    false,
    "a contract conflict must not cascade into a missing-contract diagnostic"
  );

  const refRoot = await copyFixture();
  t.after(() => rm(refRoot, { recursive: true, force: true }));
  const contract = JSON.parse(await readFile(join(refRoot, "contracts/echo.contract.json"), "utf8")) as {
    ref: { id: string; version: string };
  };
  contract.ref.id = "ludens.fixture.other";
  await writeFile(join(refRoot, "contracts/echo.contract.json"), `${JSON.stringify(contract)}\n`);
  await rewriteIntegrity(refRoot);
  expectFailure(await preflightPackage(await fixtureInput(refRoot)), ["contract_ref_mismatch"]);

  const missingInputRoot = await copyFixture();
  t.after(() => rm(missingInputRoot, { recursive: true, force: true }));
  const basePath = join(missingInputRoot, "skills/base/echo.skill.json");
  const declaration = JSON.parse(await readFile(basePath, "utf8")) as {
    definition: { inputContract: { id: string; version: string } };
  };
  declaration.definition.inputContract = { id: "ludens.fixture.missing", version: "1" };
  await writeFile(basePath, `${JSON.stringify(declaration, null, 2)}\n`);
  await rewriteIntegrity(missingInputRoot);
  expectFailure(await preflightPackage(await fixtureInput(missingInputRoot)), ["base_contract_missing"]);
});

test("Base namespace, game version, implementation, and derived assets fail closed", async (t) => {
  const root = await copyFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = await readManifest(root);
  manifest.skillNamespace = "minecraft.other";
  await writeManifest(root, manifest);
  expectFailure(await preflightPackage(await fixtureInput(root)), ["base_namespace_mismatch"]);

  const versionRoot = await copyFixture();
  t.after(() => rm(versionRoot, { recursive: true, force: true }));
  const versionBase = join(versionRoot, "skills/base/echo.skill.json");
  const versionDeclaration = JSON.parse(await readFile(versionBase, "utf8")) as {
    definition: { gameVersionRequirement: { value: string } };
  };
  versionDeclaration.definition.gameVersionRequirement.value = "1.19.4";
  await writeFile(versionBase, `${JSON.stringify(versionDeclaration, null, 2)}\n`);
  await rewriteIntegrity(versionRoot);
  expectFailure(await preflightPackage(await fixtureInput(versionRoot)), ["base_game_version_incompatible"]);

  const implementationRoot = await copyFixture();
  t.after(() => rm(implementationRoot, { recursive: true, force: true }));
  const implementationBase = join(implementationRoot, "skills/base/echo.skill.json");
  const implementationDeclaration = JSON.parse(await readFile(implementationBase, "utf8")) as {
    implementation: { implementationVersion: string };
  };
  implementationDeclaration.implementation.implementationVersion = "2.0.0";
  await writeFile(implementationBase, `${JSON.stringify(implementationDeclaration, null, 2)}\n`);
  await rewriteIntegrity(implementationRoot);
  expectFailure(await preflightPackage(await fixtureInput(implementationRoot)), ["base_manifest_mismatch"]);

  const derivedRoot = await copyFixture();
  t.after(() => rm(derivedRoot, { recursive: true, force: true }));
  await cp(join(derivedRoot, "skills/base/echo.skill.json"), join(derivedRoot, "skills/base/derived.echo.json"));
  const derivedManifest = await readManifest(derivedRoot);
  derivedManifest.assets.skills.derived.push({
    path: "skills/base/derived.echo.json",
    skillId: "fixture.derived-echo",
    version: "1.0.0",
  });
  await writeManifest(derivedRoot, derivedManifest);
  await rewriteIntegrity(derivedRoot);
  expectFailure(await preflightPackage(await fixtureInput(derivedRoot)), ["derived_deferred"]);
});

test("knowledge references and applicability are checked", async (t) => {
  const domainRoot = await copyFixture();
  t.after(() => rm(domainRoot, { recursive: true, force: true }));
  const domainManifest = await readManifest(domainRoot);
  domainManifest.assets.knowledge[0]!.domainId = "minecraft.fixture.unknown";
  await writeManifest(domainRoot, domainManifest);
  expectFailure(await preflightPackage(await fixtureInput(domainRoot)), ["knowledge_domain_missing"]);

  const versionRoot = await copyFixture();
  t.after(() => rm(versionRoot, { recursive: true, force: true }));
  const versionManifest = await readManifest(versionRoot);
  versionManifest.assets.knowledge[0]!.applicability = { gameVersion: "1.19.4" };
  await writeManifest(versionRoot, versionManifest);
  expectFailure(await preflightPackage(await fixtureInput(versionRoot)), ["knowledge_applicability_invalid"]);
});

test("event schemas must be valid JSON Schema 2020-12", async (t) => {
  const root = await copyFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const schema = JSON.parse(await readFile(join(root, "events/notice.schema.json"), "utf8")) as {
    $schema: string;
  };
  schema.$schema = "http://json-schema.org/draft-07/schema#";
  await writeFile(join(root, "events/notice.schema.json"), `${JSON.stringify(schema, null, 2)}\n`);
  await rewriteIntegrity(root);
  expectFailure(await preflightPackage(await fixtureInput(root)), ["event_schema_invalid"]);
});

// Static guard: the consumer sample must never import the adapter runtime.
// Behavioral evidence is the clean-consumer run, where createBot stays at 0.
test("preflight performs no connection or runtime import", async () => {
  const source = await readFile(join(repoRoot, "examples/consumer/preflight.ts"), "utf8");
  assert.equal(source.includes("mineflayer"), false);
  assert.equal(source.includes("from \"../src"), false);
  assert.equal(source.includes("createMinecraftAdapter"), false);
  assert.equal(source.includes("initialize("), false);
});

test("the fixture contract keeps the fixed 128-byte bytes", async () => {
  const bytes = await readFile(join(fixtureRoot, "contracts/echo.contract.json"));
  assert.equal(bytes.length, 128);
  assert.equal(
    `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    "sha256:030bb2d3d609ae17679b56d6c52195b5fb5851f3c794c35d14cce84684e678c0"
  );
});

test("a one-byte change is caught by integrity", async (t) => {
  const root = await copyFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "contracts/echo.contract.json");
  const bytes = await readFile(path);
  bytes[40] = (bytes[40] ?? 0) ^ 0x01;
  await writeFile(path, bytes);
  expectFailure(await preflightPackage(await fixtureInput(root)), ["integrity_digest_mismatch"]);
});
