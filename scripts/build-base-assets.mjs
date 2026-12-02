#!/usr/bin/env node
/**
 * Derives the manifest Base/Contract asset declarations from the committed
 * declaration files and records their integrity digests.
 *
 * Declaration files are authoritative. This script never rewrites them; it
 * only checks their internal consistency against the manifest namespace and
 * the committed contract set, then writes `assets.contracts`,
 * `assets.skills.base` and the integrity entries under `assets/contracts/`
 * and `assets/skills/`.
 * Declaration text (including the projectile.deflect hold/release guard) lives
 * beside the two contracts for each skill. Discovery requires no per-skill list.
 *
 * The TypeScript parser in `src/base/declaration.ts` is the runtime authority.
 * This script repeats only the structural checks needed to derive the manifest
 * and digests; `test/base-declarations.test.ts` parses the committed files with
 * the real parser, so drift between the two fails the test suite.
 *
 * Usage:
 *   node scripts/build-base-assets.mjs [--check]
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { digestFile, replaceIntegrityOwnedBy } from "./lib/package-integrity.mjs";

const ASSET_ROOT = "assets";
const CONTRACT_DIRECTORY = "assets/contracts/minecraft-java-1.20.1";
const SKILL_DIRECTORY = "assets/skills/base";
/** Manifest paths are relative to the declaration package root (`assets/`). */
const manifestRelative = (path) => path.slice(ASSET_ROOT.length + 1);
const OWNED_INTEGRITY_PREFIXES = ["contracts/", "skills/"];
const EXPECTED_CONTRACT_KINDS = ["input", "output"];

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const checkOnly = process.argv.includes("--check");
const manifestPath = join(repoRoot, "assets", "ludens.game.json");

function fail(message) {
  throw new Error(message);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(`${label} must be a non-empty string`);
  }
  return value;
}

function readJson(relativePath) {
  return JSON.parse(readFileSync(join(repoRoot, relativePath), "utf8"));
}

function contractKey(ref) {
  return `${ref.id}@${ref.version}`;
}

function readContractRef(value, label) {
  if (!isRecord(value)) fail(`${label} must be an object`);
  return {
    id: nonEmptyString(value.id, `${label}.id`),
    version: nonEmptyString(value.version, `${label}.version`),
  };
}

function readContracts() {
  if (!existsSync(join(repoRoot, CONTRACT_DIRECTORY))) {
    fail(`contract directory not found: ${CONTRACT_DIRECTORY}`);
  }
  const files = readdirSync(join(repoRoot, CONTRACT_DIRECTORY))
    .filter((name) => name.endsWith(".contract.json"))
    .sort();
  if (files.length === 0) fail("no contract assets found");

  const contracts = [];
  const refs = new Set();
  for (const file of files) {
    const relativePath = `${CONTRACT_DIRECTORY}/${file}`;
    const value = readJson(relativePath);
    if (!isRecord(value)) fail(`${relativePath}: contract must be an object`);
    const ref = readContractRef(value.ref, `${relativePath}: ref`);
    if (!isRecord(value.input)) fail(`${relativePath}: input schema is missing`);
    if (!isRecord(value.output)) fail(`${relativePath}: output schema is missing`);
    const key = contractKey(ref);
    if (refs.has(key)) fail(`${relativePath}: duplicate contract ${key}`);
    refs.add(key);
    if (!EXPECTED_CONTRACT_KINDS.some((kind) => file.endsWith(`.${kind}.contract.json`))) {
      fail(`${relativePath}: contract file must be named <name>.input|output.contract.json`);
    }
    contracts.push({ ...ref, path: manifestRelative(relativePath) });
  }
  contracts.sort((left, right) => contractKey(left).localeCompare(contractKey(right)));
  return { contracts, refs };
}

function readDeclarations(manifest, contractRefs) {
  if (!existsSync(join(repoRoot, SKILL_DIRECTORY))) {
    fail(`Base skill directory not found: ${SKILL_DIRECTORY}`);
  }
  const files = readdirSync(join(repoRoot, SKILL_DIRECTORY))
    .filter((name) => name.endsWith(".skill.json"))
    .sort();
  if (files.length === 0) fail("no Base skill declarations found");

  const declarations = [];
  const skillKeys = new Set();
  for (const file of files) {
    const relativePath = `${SKILL_DIRECTORY}/${file}`;
    const value = readJson(relativePath);
    if (!isRecord(value) || !isRecord(value.definition) || !isRecord(value.implementation)) {
      fail(`${relativePath}: declaration requires definition and implementation objects`);
    }
    const definition = value.definition;
    const implementation = value.implementation;
    if (
      "providerRegistrationRevision" in value ||
      "providerRegistrationRevision" in definition ||
      "providerRegistrationRevision" in implementation
    ) {
      fail(`${relativePath}: providerRegistrationRevision is computed by the loader`);
    }
    if (definition.kind !== "base") fail(`${relativePath}: definition.kind must be base`);
    if (definition.namespace !== manifest.skillNamespace) {
      fail(`${relativePath}: namespace must equal ${manifest.skillNamespace}`);
    }
    const skillId = nonEmptyString(definition.skillId, `${relativePath}: skillId`);
    const version = nonEmptyString(definition.version, `${relativePath}: version`);
    const key = `${skillId}@${version}`;
    if (skillKeys.has(key)) fail(`${relativePath}: duplicate Base skill ${key}`);
    skillKeys.add(key);
    if (definition.lineage !== null && definition.lineage !== undefined) {
      fail(`${relativePath}: a Base declaration must not carry lineage`);
    }
    if (!Array.isArray(definition.dependencyRefs) || definition.dependencyRefs.length > 0) {
      fail(`${relativePath}: v1 dependencyRefs must be an empty array`);
    }
    const input = readContractRef(definition.inputContract, `${relativePath}: inputContract`);
    const output = readContractRef(definition.outputContract, `${relativePath}: outputContract`);
    if (input.id === output.id) {
      fail(`${relativePath}: input and output contracts must be distinct`);
    }
    for (const ref of [input, output]) {
      if (!contractRefs.has(contractKey(ref))) {
        fail(`${relativePath}: missing contract ${contractKey(ref)}`);
      }
    }
    const execution = definition.execution;
    if (!isRecord(execution) || execution.type !== "base") {
      fail(`${relativePath}: execution.type must be base`);
    }
    readContractRef(execution.contract, `${relativePath}: execution.contract`);
    const bindingKey = nonEmptyString(implementation.bindingKey, `${relativePath}: bindingKey`);
    const implementationId = nonEmptyString(
      implementation.implementationId,
      `${relativePath}: implementationId`
    );
    const implementationVersion = nonEmptyString(
      implementation.implementationVersion,
      `${relativePath}: implementationVersion`
    );
    declarations.push({
      path: manifestRelative(relativePath),
      skillId,
      version,
      bindingKey,
      implementationId,
      implementationVersion,
    });
  }
  declarations.sort((left, right) =>
    `${left.skillId}@${left.version}`.localeCompare(`${right.skillId}@${right.version}`)
  );
  return declarations;
}

function main() {
  const committed = readJson("assets/ludens.game.json");
  const { contracts, refs } = readContracts();
  const baseSkills = readDeclarations(committed, refs);
  const eventSchemaPaths = committed.assets.eventContracts.map(
    (entry) => entry.path
  );
  const paths = [
    ...contracts.map((entry) => entry.path),
    ...baseSkills.map((entry) => entry.path),
    ...eventSchemaPaths,
  ];

  const manifest = structuredClone(committed);
  manifest.assets.contracts = contracts.map(({ id, version, path }) => ({
    id,
    version,
    path,
  }));
  manifest.assets.skills = {
    base: baseSkills,
    derived: manifest.assets.skills.derived,
  };
  if (manifest.assets.skills.derived.length > 0) {
    fail("Derived assets are deferred; assets.skills.derived must stay empty");
  }
  manifest.integrity = {
    algorithm: "sha256",
    files: replaceIntegrityOwnedBy(
      committed.integrity.files,
      OWNED_INTEGRITY_PREFIXES,
      paths.map((path) => digestFile(join(repoRoot, ASSET_ROOT), path))
    ),
  };

  if (checkOnly) {
    if (JSON.stringify(committed) !== JSON.stringify(manifest)) {
      fail("assets/ludens.game.json is out of date");
    }
  } else {
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  console.log(
    `${checkOnly ? "verified" : "wrote"} ${contracts.length} contracts and ` +
      `${baseSkills.length} Base skill declarations`
  );
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
