/**
 * E3 fixture: ingest one package asset in its own process and write the
 * anchored document ref for a second process to read.
 *
 * Usage: node knowledge-ingest-child.ts <db> <ref-out> <assetId>
 */

import { writeFile } from "node:fs/promises";

import { createSqliteKnowledgeProvider } from "@ludensagent/cognitive-resources/knowledge-sqlite";

import { applyKnowledgeAssetPlan } from "../../src/knowledge/index.ts";
import { loadKnowledgePlan } from "./knowledge-package-plan.ts";

const [dbPath, refPath, assetId] = process.argv.slice(2);
if (dbPath === undefined || refPath === undefined || assetId === undefined) {
  throw new Error("usage: knowledge-ingest-child <db> <ref-out> <assetId>");
}

const plan = await loadKnowledgePlan({ onlyAssetId: assetId });
const provider = await createSqliteKnowledgeProvider({
  filePath: dbPath,
  providerId: "minecraft-knowledge",
});
try {
  const report = await applyKnowledgeAssetPlan({
    provider,
    plan,
    mode: "ingest",
    context: { scope: { type: "global" } },
  });
  const item = report.items[0];
  if (item === undefined || item.assetId !== assetId) {
    throw new Error("ingest did not return the requested asset");
  }
  await writeFile(refPath, JSON.stringify(item.result.document.ref));
} finally {
  await provider.close?.();
}
