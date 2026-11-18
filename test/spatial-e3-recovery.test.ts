import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const run = promisify(execFile);
const CHILD = fileURLToPath(new URL("./fixtures/spatial-e3-child.ts", import.meta.url));

async function child(mode: "write" | "read", databasePath: string) {
  const { stdout } = await run(process.execPath, [CHILD, mode, databasePath], {
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout) as Record<string, unknown>;
}

test("E3: a checkpoint written by one process is recovered by another process", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-spatial-e3-"));
  const databasePath = join(directory, "spatial.sqlite");
  try {
    const written = await child("write", databasePath);
    assert.equal(written.accepted, 6);
    assert.equal(written.anchor, "inserted");
    assert.equal(written.factsCommitted, true);
    assert.equal(written.completed, true);
    assert.equal(written.dirty, false);

    const recovered = await child("read", databasePath);
    assert.equal(recovered.elements, 6);
    assert.equal(recovered.observedAt, 1_700_000_000_000);
    assert.equal(recovered.complete, false);
    assert.equal(recovered.unknown, 6);
    assert.deepEqual(recovered.states, ["partial"]);
    assert.deepEqual(recovered.anchors, [
      { ref: "overworld:4,64,4", observedAt: 1_700_000_000_000 },
    ]);
    assert.equal(recovered.completed, true);
    assert.equal(recovered.dirty, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
