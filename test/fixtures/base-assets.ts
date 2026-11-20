/**
 * Committed B12 Base assets for tests.
 *
 * Declarations are parsed with the real package context; registrations are
 * shaped exactly as L6 returns them. No test writes a second manifest or a
 * hand-maintained copy of the declaration content.
 */

import { readFile } from "node:fs/promises";

import type { GameVersionRequirement } from "@ludens/capabilities/contracts";
import type { BaseRegistration } from "@ludens/capabilities/registry/types";

import {
  createMinecraftBaseTemplates,
  minecraftBaseDefinitionIdentity,
  minecraftBaseProviderRegistrationRevision,
  parseMinecraftBaseDeclaration,
  type MinecraftBaseTemplate,
  type ParsedMinecraftBaseDeclaration,
} from "../../src/base/index.ts";

export const BASE_SKILL_PATHS = {
  blockMine: "assets/skills/base/block-mine.skill.json",
  blockPlace: "assets/skills/base/block-place.skill.json",
  moveStep: "assets/skills/base/move-step.skill.json",
} as const;

export const BASE_PROVIDER_ID = "provider.minecraft";

export interface BaseAssetManifest {
  packageId: string;
  skillNamespace: string;
  game: { supportedVersions: GameVersionRequirement };
  assets: {
    contracts: Array<{ id: string; version: string; path: string }>;
    eventContracts: Array<{ id: string; version: string; path: string }>;
    skills: {
      base: Array<{
        path: string;
        skillId: string;
        version: string;
        bindingKey: string;
        implementationId: string;
        implementationVersion: string;
      }>;
      derived: unknown[];
    };
  };
  integrity: {
    algorithm: string;
    files: Array<{ path: string; sha256: string; bytes: number }>;
  };
}

export interface BaseAssetFixture {
  readonly manifest: BaseAssetManifest;
  readonly declarations: readonly ParsedMinecraftBaseDeclaration[];
  readonly assets: readonly {
    readonly path: string;
    readonly declaration: ParsedMinecraftBaseDeclaration;
  }[];
  readonly contractValues: readonly unknown[];
}

export async function readJson<T>(relative: string): Promise<T> {
  return JSON.parse(
    await readFile(new URL(`../../${relative}`, import.meta.url), "utf8")
  ) as T;
}

export async function readBaseAssets(): Promise<BaseAssetFixture> {
  const manifest = await readJson<BaseAssetManifest>("assets/ludens.game.json");
  const contractValues: unknown[] = [];
  for (const contract of manifest.assets.contracts) {
    contractValues.push(await readJson(`assets/${contract.path}`));
  }
  const context = {
    skillNamespace: manifest.skillNamespace,
    supportedVersions: manifest.game.supportedVersions,
    contracts: manifest.assets.contracts.map(({ id, version }) => ({
      id,
      version,
    })),
  };
  const declarations = [
    await readJson(BASE_SKILL_PATHS.blockMine),
    await readJson(BASE_SKILL_PATHS.blockPlace),
    await readJson(BASE_SKILL_PATHS.moveStep),
  ].map((value) => parseMinecraftBaseDeclaration(value, context));
  const assets = manifest.assets.skills.base.map((entry) => {
    const declaration = declarations.find(
      (candidate) =>
        candidate.definition.skillId === entry.skillId &&
        candidate.definition.version === entry.version
    );
    if (declaration === undefined) {
      throw new Error(`no parsed declaration for ${entry.path}`);
    }
    return { path: entry.path, declaration };
  });
  return { manifest, declarations, assets, contractValues };
}

export function registrationFor(
  declaration: ParsedMinecraftBaseDeclaration,
  overrides: Partial<BaseRegistration> = {}
): BaseRegistration {
  const identity = minecraftBaseDefinitionIdentity(declaration);
  return {
    registrationId: `base:${declaration.definition.namespace}/${declaration.definition.skillId}@${declaration.definition.version}#${identity.contentHash}`,
    ref: identity.ref,
    providerId: BASE_PROVIDER_ID,
    providerRegistrationRevision: minecraftBaseProviderRegistrationRevision({
      providerId: BASE_PROVIDER_ID,
      definition: declaration.definition,
      implementation: declaration.implementation,
      contentHash: identity.contentHash,
    }),
    contract: declaration.definition.execution.contract,
    implementation: declaration.implementation,
    status: "registered",
    registeredBy: "installer",
    source: "test",
    registeredAt: "2026-11-19T00:00:00.000Z",
    aggregateRevision: 1,
    ...overrides,
  };
}

/** Templates whose body is never invoked; only their metadata is used. */
export function planningTemplates(): readonly MinecraftBaseTemplate[] {
  return createMinecraftBaseTemplates({
    actions: {
      mineCell: () => {
        throw new Error("planning templates must not execute");
      },
      placeCell: () => {
        throw new Error("planning templates must not execute");
      },
      moveStep: () => {
        throw new Error("planning templates must not execute");
      },
    },
  });
}
