/**
 * B11 E3: a knowledge provider that ingested an asset in one process still
 * serves the exact anchored ref after a separate process opens the same
 * file-backed store. This is process-restart evidence, not a game/E4 claim.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const INGEST_FIXTURE = fileURLToPath(
  new URL("./fixtures/knowledge-ingest-child.ts", import.meta.url)
);
const READ_FIXTURE = fileURLToPath(
  new URL("./fixtures/knowledge-read-child.ts", import.meta.url)
);

function runFixture(script: string, args: readonly string[]) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
}

test("E3: a separate process reads the exact ref produced by ingestion", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b11-knowledge-e3-"));
  const dbPath = join(directory, "knowledge.sqlite");
  const refPath = join(directory, "ref.json");
  try {
    const ingest = runFixture(INGEST_FIXTURE, [
      dbPath,
      refPath,
      "ore-distribution-and-search",
    ]);
    assert.equal(ingest.status, 0, `ingest failed: ${ingest.stderr}`);
    const ref = JSON.parse(await readFile(refPath, "utf8")) as {
      providerId: string;
      resourceType: string;
      resourceId: string;
      revision: string;
      contentHash: string;
    };
    assert.equal(ref.resourceType, "document");
    assert.equal(typeof ref.contentHash, "string");
    assert.equal(typeof ref.revision, "string");

    const read = runFixture(READ_FIXTURE, [dbPath, refPath]);
    assert.equal(read.status, 0, `read failed: ${read.stderr}`);
    const result = JSON.parse(read.stdout) as {
      title: string;
      contentHash: string;
      revision: string;
      hasApplicability: boolean;
      discovered: number;
    };
    assert.equal(result.title, "铁、煤、钻石与金矿的生成分布");
    assert.equal(result.contentHash, ref.contentHash);
    assert.equal(result.revision, ref.revision);
    assert.equal(result.hasApplicability, true);
    assert.equal(result.discovered, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
