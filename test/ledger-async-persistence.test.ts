import assert from "node:assert/strict";
import syncFs, { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { createMinecraftContainerLedger } from "../src/inventory/ledger.ts";
import { createMinecraftFootprintLedger } from "../src/spatial/footprints.ts";

const world = { worldIdentity: "world-a", worldGeneration: "gen-1" };

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function factory(kind: "containers" | "footprints", filePath: string, persistThrottleMs = 0) {
  const config = { ...world, filePath, staleAfterMs: 60_000, persistThrottleMs };
  if (kind === "footprints") {
    const ledger = createMinecraftFootprintLedger(config);
    return {
      ...ledger,
      record: (x: number, observedAt = 10_000) =>
        ledger.record("overworld", { x, y: 64, z: 0 }, observedAt),
    };
  }
  const ledger = createMinecraftContainerLedger(config);
  return {
    ...ledger,
    record: (x: number, observedAt = 10_000) =>
      ledger.record({
        ...world,
        position: { x, y: 64, z: 0 },
        dimension: "overworld",
        sourceEpoch: 1,
        blockName: "chest",
        observedAt,
        stale: false,
        confirmedEmpty: true,
        slots: [],
      }),
  };
}

for (const kind of ["containers", "footprints"] as const) {
  test(`${kind} persist off the mutation path and coalesce a burst during an atomic write`, { timeout: 5_000 }, async (t) => {
    const dir = await fs.mkdtemp(join(tmpdir(), "ledger-async-"));
    const filePath = join(dir, "ledger.json");
    const firstRename = signal();
    const releaseRename = signal();
    const finalRename = signal();
    const rename = fs.rename;
    const tempPaths: string[] = [];
    t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
      tempPaths.push(String(args[0]));
      if (tempPaths.length === 1) {
        firstRename.resolve();
        await releaseRename.promise;
      }
      await rename(...args);
      if (tempPaths.length === 2) finalRename.resolve();
    });
    syncBuiltinESMExports();
    t.after(async () => {
      releaseRename.resolve();
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await fs.rm(dir, { recursive: true, force: true });
    });

    const ledger = factory(kind, filePath);
    ledger.record(0);
    assert.equal(existsSync(filePath), false, "record returns before publishing a file");
    await firstRename.promise;
    ledger.record(4);
    ledger.record(8);
    ledger.record(12);
    if ("removeAt" in ledger) assert.equal(ledger.removeAt("overworld", { x: 0, y: 64, z: 0 }), true);
    assert.equal(existsSync(filePath), false, "mutations return while the first rename is pending");
    releaseRename.resolve();
    await finalRename.promise;

    assert.equal(new Set(tempPaths).size, 2);
    assert.equal(tempPaths.length, 2);
    assert.deepEqual(await fs.readdir(dir), ["ledger.json"]);
    const reloaded = factory(kind, filePath).readAll(10_001);
    assert.deepEqual(reloaded.map((fact) => fact.position.x), kind === "containers" ? [4, 8, 12] : [0, 4, 8, 12]);
    assert.ok(reloaded.every((fact) => fact.stale && fact.fromPriorSession));
  });

  test(`${kind} preserve the previous file after bounded rename retries and recover on a later record`, { timeout: 5_000 }, async (t) => {
    const dir = await fs.mkdtemp(join(tmpdir(), "ledger-failed-"));
    const filePath = join(dir, "ledger.json");
    const ledger = factory(kind, filePath);
    ledger.record(0);
    ledger.flush();
    const previous = await fs.readFile(filePath, "utf8");
    const removedTemp = signal();
    const recovered = signal();
    const { rename, rm } = fs;
    const failureCodes = ["EPERM", "EBUSY", "EACCES"];
    const tempPaths: string[] = [];
    t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
      tempPaths.push(String(args[0]));
      const code = failureCodes[tempPaths.length - 1];
      if (code !== undefined) throw Object.assign(new Error("rename denied"), { code });
      await rename(...args);
      recovered.resolve();
    });
    t.mock.method(fs, "rm", async (...args: Parameters<typeof rm>) => {
      await rm(...args);
      if (args[0] === tempPaths[0]) removedTemp.resolve();
    });
    syncBuiltinESMExports();
    t.after(async () => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await fs.rm(dir, { recursive: true, force: true });
    });

    ledger.record(4);
    await removedTemp.promise;
    assert.equal(tempPaths.length, 3);
    assert.equal(new Set(tempPaths).size, 1, "rename retries reuse the staged snapshot");
    assert.equal(await fs.readFile(filePath, "utf8"), previous);
    assert.deepEqual(await fs.readdir(dir), ["ledger.json"]);

    ledger.record(8);
    await recovered.promise;
    assert.equal(tempPaths.length, 4);
    assert.notEqual(tempPaths[3], tempPaths[0]);
    assert.deepEqual(await fs.readdir(dir), ["ledger.json"]);
    assert.deepEqual(factory(kind, filePath).readAll(10_001).map((fact) => fact.position.x), [0, 4, 8]);
  });

  test(`${kind} flush publishes the newest snapshot before a pending rename can finish`, { timeout: 5_000 }, async (t) => {
    const dir = await fs.mkdtemp(join(tmpdir(), "ledger-flush-"));
    const filePath = join(dir, "ledger.json");
    const pendingRename = signal();
    const releaseRename = signal();
    const cleanedUp = signal();
    const { rename, rm } = fs;
    const renameSync = syncFs.renameSync;
    let syncAttempts = 0;
    t.mock.method(syncFs, "renameSync", (...args: Parameters<typeof renameSync>) => {
      syncAttempts += 1;
      if (syncAttempts === 1) throw Object.assign(new Error("rename denied"), { code: "EPERM" });
      renameSync(...args);
    });
    t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
      pendingRename.resolve();
      await releaseRename.promise;
      await rename(...args);
    });
    t.mock.method(fs, "rm", async (...args: Parameters<typeof rm>) => {
      await rm(...args);
      cleanedUp.resolve();
    });
    syncBuiltinESMExports();
    t.after(async () => {
      releaseRename.resolve();
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await fs.rm(dir, { recursive: true, force: true });
    });

    const ledger = factory(kind, filePath);
    ledger.record(0);
    await pendingRename.promise;
    ledger.record(4);
    ledger.flush();
    assert.equal(syncAttempts, 2);
    const flushed = factory(kind, filePath).readAll(10_001);
    assert.deepEqual(flushed.map((fact) => fact.position.x), [0, 4]);
    releaseRename.resolve();
    await cleanedUp.promise;
    assert.deepEqual(factory(kind, filePath).readAll(10_001), flushed);
    assert.deepEqual(await fs.readdir(dir), ["ledger.json"]);
  });
}

test("a footprint recorded during a write still observes the configured throttle", { timeout: 5_000 }, async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "ledger-throttle-"));
  const filePath = join(dir, "ledger.json");
  const pendingRename = signal();
  const releaseRename = signal();
  const published = signal();
  const { mkdir, rename } = fs;
  const startingWrites = t.mock.method(fs, "mkdir", mkdir);
  t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    pendingRename.resolve();
    await releaseRename.promise;
    await rename(...args);
    published.resolve();
  });
  syncBuiltinESMExports();
  t.after(async () => {
    releaseRename.resolve();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  const ledger = factory("footprints", filePath, 5_000);
  ledger.record(0, 10_000);
  await pendingRename.promise;
  ledger.record(4, 11_000);
  releaseRename.resolve();
  await published.promise;
  await setImmediate();
  assert.equal(startingWrites.mock.callCount(), 1);
  assert.deepEqual(factory("footprints", filePath).readAll(11_001).map((fact) => fact.position.x), [0]);
  ledger.flush();
  assert.deepEqual(factory("footprints", filePath).readAll(11_001).map((fact) => fact.position.x), [0, 4]);
});
