/**
 * Shared test seam: load the committed package declarations and asset text
 * into a B11 plan. Used by the in-process E2 test and the separate-process E3
 * restore fixtures.
 */

import { readFile } from "node:fs/promises";

import {
  createKnowledgeAssetPlan,
  type KnowledgeAssetInput,
  type KnowledgeAssetPlan,
  type KnowledgeDomainDeclaration,
} from "../../src/knowledge/index.ts";

export const FETCHED_AT = 1_700_000_000_000;
export const SOURCE_PROVIDER = "minecraft-adapter.knowledge";

interface ManifestView {
  packageId: string;
  assets: {
    knowledgeDomains: KnowledgeDomainDeclaration[];
    knowledge: Array<Omit<KnowledgeAssetInput, "content">>;
  };
}

export async function loadManifest(): Promise<ManifestView> {
  return JSON.parse(
    await readFile(new URL("../../assets/ludens.game.json", import.meta.url), "utf8")
  ) as ManifestView;
}

export async function loadKnowledgePlan(
  options: {
    readonly onlyAssetId?: string;
    readonly replaceContent?: { readonly assetId: string; readonly content: string };
    readonly verification?: "unverified" | "verified";
  } = {}
): Promise<KnowledgeAssetPlan> {
  const manifest = await loadManifest();
  const assets: KnowledgeAssetInput[] = [];
  for (const declaration of manifest.assets.knowledge) {
    if (options.onlyAssetId !== undefined && declaration.assetId !== options.onlyAssetId) {
      continue;
    }
    const content = await readFile(
      new URL(`../../assets/${declaration.path}`, import.meta.url),
      "utf8"
    );
    assets.push({
      ...declaration,
      content:
        options.replaceContent?.assetId === declaration.assetId
          ? options.replaceContent.content
          : content,
      ...(options.verification === undefined ? {} : { verification: options.verification }),
    });
  }
  return createKnowledgeAssetPlan({
    packageId: manifest.packageId,
    sourceProviderId: SOURCE_PROVIDER,
    fetchedAt: FETCHED_AT,
    domains: manifest.assets.knowledgeDomains,
    assets,
  });
}
