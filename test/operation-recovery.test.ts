/**
 * E3: two independent processes share one durable operation ledger.
 *
 * The child process stops at four controlled points. A fresh process later
 * queries, retries or settles the same operation id. The action-write counter
 * lives outside the ledger and proves how many packets actually reached the
 * transport.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const CHILD = fileURLToPath(new URL("./fixtures/b06-operation-child.ts", import.meta.url));
const OPERATION_ID = "op-e3-operation";

interface ChildResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

function runChild(
  mode: string,
  ledgerDirectory: string,
  counterFile: string,
  operationId = OPERATION_ID
): Promise<ChildResult> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [CHILD, mode, ledgerDirectory, counterFile, "gen-1", operationId],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 10_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

function lastJson(result: ChildResult): Record<string, unknown> {
  const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length > 0, `child produced no output: ${result.stderr}`);
  return JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>;
}

async function writeCount(counterFile: string): Promise<number> {
  try {
    const text = await readFile(counterFile, "utf8");
    return text.split(/\r?\n/).filter(Boolean).length;
  } catch {
    return 0;
  }
}

async function fixture(): Promise<{ directory: string; counter: string }> {
  const root = await mkdtemp(join(tmpdir(), "b06-e3-"));
  return { directory: join(root, "ledger"), counter: join(root, "writes.log") };
}

test("E3-1: a reservation without dispatch safely continues exactly once", async () => {
  const { directory, counter } = await fixture();
  const reserved = await runChild("reserve", directory, counter);
  assert.equal(reserved.code, 0, reserved.stderr);
  assert.deepEqual(lastJson(reserved), { kind: "reserved" });
  assert.equal(await writeCount(counter), 0);

  const invoked = await runChild("invoke", directory, counter);
  assert.equal(invoked.code, 0, invoked.stderr);
  const result = lastJson(invoked);
  assert.equal(result.status, "completed");
  assert.equal(result.operationId, OPERATION_ID);
  assert.equal(await writeCount(counter), 1);

  const repeated = await runChild("invoke", directory, counter);
  assert.equal(repeated.code, 0, repeated.stderr);
  const repeatedResult = lastJson(repeated);
  assert.equal(repeatedResult.status, "completed");
  assert.equal(repeatedResult.observedAt, result.observedAt);
  assert.equal(await writeCount(counter), 1);

  const lookup = await runChild("lookup", directory, counter);
  assert.equal(lookup.code, 0, lookup.stderr);
  assert.deepEqual(lastJson(lookup), {
    status: "known",
    reason: null,
    resultOperationId: OPERATION_ID,
    resultStatus: "completed",
    effectsKnown: true,
  });
  await rm(join(directory, ".."), { recursive: true, force: true });
});

test("E3-2: a durable dispatch mark before the first write never writes and stays unknown", async () => {
  const { directory, counter } = await fixture();
  const stopped = await runChild("dispatch-exit", directory, counter);
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.equal(await writeCount(counter), 0);

  const lookup = await runChild("lookup", directory, counter);
  assert.equal(lookup.code, 0, lookup.stderr);
  assert.deepEqual(lastJson(lookup), {
    status: "unknown",
    reason: "dispatch_result_unknown",
    resultOperationId: null,
    resultStatus: null,
    effectsKnown: null,
  });

  const retried = await runChild("invoke", directory, counter);
  assert.equal(retried.code, 0, retried.stderr);
  const result = lastJson(retried);
  assert.equal(result.status, "unknown");
  assert.equal(await writeCount(counter), 0);
  await rm(join(directory, ".."), { recursive: true, force: true });
});

test("E3-3: a game write with no durable terminal result is never repeated", async () => {
  const { directory, counter } = await fixture();
  const stopped = await runChild("write-exit", directory, counter);
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.equal(await writeCount(counter), 1);

  const lookup = await runChild("lookup", directory, counter);
  assert.equal(lookup.code, 0, lookup.stderr);
  const lookupResult = lastJson(lookup);
  assert.equal(lookupResult.status, "unknown");
  assert.equal(lookupResult.reason, "dispatch_result_unknown");

  const retried = await runChild("invoke", directory, counter);
  assert.equal(retried.code, 0, retried.stderr);
  assert.equal(lastJson(retried).status, "unknown");
  assert.equal(await writeCount(counter), 1);
  await rm(join(directory, ".."), { recursive: true, force: true });
});

test("E3-4: a persisted terminal result is read back without a new write or double settlement", async () => {
  const { directory, counter } = await fixture();
  const completed = await runChild("complete-exit", directory, counter);
  assert.equal(completed.code, 0, completed.stderr);
  const original = lastJson(completed);
  assert.equal(original.status, "completed");
  assert.equal(await writeCount(counter), 1);

  const lookup = await runChild("lookup", directory, counter);
  assert.equal(lookup.code, 0, lookup.stderr);
  assert.deepEqual(lastJson(lookup), {
    status: "known",
    reason: null,
    resultOperationId: OPERATION_ID,
    resultStatus: "completed",
    effectsKnown: true,
  });

  const settled = await runChild("settle", directory, counter);
  assert.equal(settled.code, 0, settled.stderr);
  assert.deepEqual(lastJson(settled), {
    status: "known",
    resultOperationId: OPERATION_ID,
    resultStatus: "completed",
  });
  assert.equal(await writeCount(counter), 1);

  const repeated = await runChild("invoke", directory, counter);
  assert.equal(repeated.code, 0, repeated.stderr);
  const repeatedResult = lastJson(repeated);
  assert.equal(repeatedResult.status, "completed");
  assert.equal(repeatedResult.observedAt, original.observedAt);
  assert.equal(await writeCount(counter), 1);
  await rm(join(directory, ".."), { recursive: true, force: true });
});
