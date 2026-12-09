/**
 * Shared helpers for the consumer preflight tests.
 *
 * These helpers copy the fixture package to a temporary directory, rewrite
 * integrity records after a semantic mutation, and provide the standard
 * trusted inputs. They are test-only and are never packaged.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  DiagnosticCode,
  PreflightInput,
  PreflightResult,
} from "../../examples/consumer/preflight.ts";

export const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
export const fixtureRoot = fileURLToPath(new URL("./package/", import.meta.url));
export const schemaPath = fileURLToPath(new URL("../../schema/ludens-game-manifest.schema.json", import.meta.url));

export const FIXTURE_CORE_VIEW = {
  adapterId: "minecraft-fixture",
  gameId: "minecraft",
  extensionVersion: "0.1.0",
  capabilities: [],
  eventTypes: [],
} as const;

export const SHARED_PACKAGE = {
  packageId: "ludens.minecraft.shared",
  version: "1.0.0",
  dependencies: [],
} as const;

export interface ManifestShape {
  packageId: string;
  packageVersion: string;
  game: {
    gameId: string;
    supportedVersions:
      | { type: "exact"; scheme: string; value: string }
      | { type: "one_of"; scheme: string; values: string[] };
  };
  skillNamespace: string;
  adapter: { adapterId: string; runtimeVersion: string; runtime: { moduleId: string } };
  dependencies: {
    packageId: string;
    version:
      | { type: "exact"; value: string }
      | { type: "one_of"; values: string[] };
  }[];
  assets: {
    knowledgeDomains: { domainId: string; authority?: string }[];
    knowledge: {
      assetId: string;
      domainId: string;
      path: string;
      mediaType?: string;
      authority?: string;
      canonicalId?: string;
      applicability?: { gameVersion?: string };
    }[];
    contracts: { id: string; version: string; path: string }[];
    skills: {
      base: Record<string, string>[];
      derived: { path: string; skillId: string; version: string }[];
    };
    observationContracts: { id: string; version: string; path: string }[];
    eventContracts: { id: string; version: string; path: string }[];
  };
  integrity: { files: { path: string; sha256: string; bytes: number }[] };
}

export async function digest(path: string): Promise<string> {
  const bytes = await readFile(path);
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function copyFixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-preflight-"));
  await cp(fixtureRoot, dir, { recursive: true });
  return dir;
}

export async function readManifest(root: string): Promise<ManifestShape> {
  return JSON.parse(await readFile(join(root, "ludens.game.json"), "utf8")) as ManifestShape;
}

export async function writeManifest(root: string, manifest: ManifestShape): Promise<void> {
  await writeFile(join(root, "ludens.game.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

export function references(manifest: ManifestShape): string[] {
  return [
    ...manifest.assets.knowledge.map((entry) => entry.path),
    ...manifest.assets.contracts.map((entry) => entry.path),
    ...manifest.assets.skills.base.map((entry) => entry.path),
    ...manifest.assets.skills.derived.map((entry) => entry.path),
    ...manifest.assets.observationContracts.map((entry) => entry.path),
    ...manifest.assets.eventContracts.map((entry) => entry.path),
  ];
}

export async function rewriteIntegrity(root: string): Promise<void> {
  const manifest = await readManifest(root);
  const files = [];
  for (const path of new Set(references(manifest))) {
    const bytes = await readFile(join(root, path));
    files.push({
      path,
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      bytes: bytes.length,
    });
  }
  manifest.integrity.files = files;
  await writeManifest(root, manifest);
}

export async function fixtureInput(root: string): Promise<PreflightInput> {
  const contract = JSON.parse(
    await readFile(join(root, "contracts/echo.contract.json"), "utf8")
  ) as unknown;
  return {
    assetRoot: root,
    manifestPath: "ludens.game.json",
    manifestSchemaPath: schemaPath,
    coreView: FIXTURE_CORE_VIEW,
    allowedBuiltins: [
      {
        moduleId: "@ludensagent/minecraft-adapter",
        packageId: "ludens.minecraft.fixture",
        packageVersion: "1.0.0",
        adapterId: "minecraft-fixture",
        runtimeVersion: "0.1.0",
        artifactSha256: await digest(join(root, "runtime/builtin.js")),
      },
    ],
    runtimeArtifactPath: "runtime/builtin.js",
    installedPackages: [SHARED_PACKAGE],
    installedContracts: [
      {
        kind: "contract",
        id: "ludens.fixture.echo",
        version: "1",
        definition: contract,
        source: "installed:ludens.minecraft.shared",
      },
    ],
  };
}

export function expectFailure(result: PreflightResult, expected: readonly DiagnosticCode[]): void {
  assert.equal(result.ok, false);
  assert.equal(result.plan, null, "a failed preflight must not expose a partial plan");
  const codes = result.diagnostics.map((entry) => entry.code);
  for (const code of expected) {
    assert.ok(codes.includes(code), `expected ${code}, got ${codes.join(", ")}`);
  }
}
