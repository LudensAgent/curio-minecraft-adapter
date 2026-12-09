/**
 * E3 fixture: open the existing knowledge database in a fresh process, read
 * the exact anchored ref written by the ingest process, and report the
 * document identity plus a bounded discovery count.
 *
 * Usage: node knowledge-read-child.ts <db> <ref-json>
 */

import { readFile } from "node:fs/promises";

import type { KnowledgeExactRef } from "@ludensagent/cognitive-resources/knowledge/contracts";
import { createSqliteKnowledgeProvider } from "@ludensagent/cognitive-resources/knowledge-sqlite";

const [dbPath, refPath] = process.argv.slice(2);
if (dbPath === undefined || refPath === undefined) {
  throw new Error("usage: knowledge-read-child <db> <ref-json>");
}

const ref = JSON.parse(await readFile(refPath, "utf8")) as KnowledgeExactRef;
const provider = await createSqliteKnowledgeProvider({
  filePath: dbPath,
  providerId: "minecraft-knowledge",
});
try {
  const context = { scope: { type: "global" } } as const;
  const read = await provider.read({ ref }, context);
  if (read === null) {
    throw new Error("exact read returned null after reopen");
  }
  const discovered = await provider.discover(
    { documentTypes: ["document"], limit: 10 },
    context
  );
  process.stdout.write(
    JSON.stringify({
      title: read.title,
      contentHash: read.ref.contentHash,
      revision: read.ref.revision,
      hasApplicability: read.content.includes("## Applicability"),
      discovered: discovered.items.length,
    })
  );
} finally {
  await provider.close?.();
}
