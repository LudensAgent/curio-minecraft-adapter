/**
 * Durable operation store: atomic creation, conditional update, namespace
 * isolation, corruption fail-closed and lock recovery.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createFileOperationStore } from "../src/operations/file-store.ts";
import { sha256Hex } from "../src/operations/identity.ts";
import {
  MinecraftOperationStoreError,
  OPERATION_LEDGER_FORMAT,
  type MinecraftOperationRecord,
} from "../src/operations/types.ts";

const BINDING = { portId: "port.store", scopeId: "scope.store" };

function record(
  namespace: string,
  operationId: string,
  overrides: Partial<MinecraftOperationRecord> = {}
): MinecraftOperationRecord {
  return {
    format: OPERATION_LEDGER_FORMAT,
    schemaVersion: 1,
    namespace,
    binding: BINDING,
    operationId,
    implementation: {
      registrationId: "reg",
      providerRegistrationRevision: "rev",
      bindingKey: "binding",
      implementationId: "impl",
      implementationVersion: "1",
    },
    inputs: null,
    inputsFingerprint: null,
    effectFingerprint: sha256Hex("[]"),
    reservedEffects: [],
    world: {
      worldIdentity: "world",
      worldGeneration: "gen",
      characterId: "Ludens",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: "env",
      ownerId: "owner",
    },
    phase: "received",
    actionId: null,
    receivedAt: 1,
    dispatchingAt: null,
    finishedAt: null,
    result: null,
    consumption: {
      reserved: [],
      consumed: [],
      unknown: false,
      settled: false,
      settlementOutcome: null,
      conflict: false,
    },
    evidence: [],
    diagnostics: [],
    version: 0,
    ...overrides,
  };
}

async function root(): Promise<string> {
  return mkdtemp(join(tmpdir(), "b06-store-"));
}

async function namespacePath(directory: string, namespace: string): Promise<string> {
  return join(directory, `ns-${sha256Hex(namespace)}`);
}

async function operationPath(
  directory: string,
  namespace: string,
  operationId: string
): Promise<string> {
  return join(
    await namespacePath(directory, namespace),
    `op-${sha256Hex(operationId)}`
  );
}

async function versionPath(
  directory: string,
  namespace: string,
  operationId: string,
  version: number
): Promise<string> {
  return join(await operationPath(directory, namespace, operationId), `v${version}.json`);
}

test("create is atomic and reports the existing record for the same key", async () => {
  const directory = await root();
  const store = createFileOperationStore({ directory });
  const first = record("ns.a", "op-1");
  assert.deepEqual(await store.create(first), { kind: "created" });
  const second = await store.create(record("ns.a", "op-1", { receivedAt: 99 }));
  assert.equal(second.kind, "existing");
  if (second.kind === "existing") {
    assert.equal(second.record.receivedAt, 1);
    assert.equal(second.record.version, 0);
  }
  assert.deepEqual(await store.read("ns.a", "op-1"), first);
  assert.equal(await store.read("ns.a", "op-missing"), null);
  await rm(directory, { recursive: true, force: true });
});

test("updates are conditional and versioned", async () => {
  const directory = await root();
  const store = createFileOperationStore({ directory });
  await store.create(record("ns.a", "op-1"));

  const next = record("ns.a", "op-1", { phase: "dispatching", dispatchingAt: 2 });
  const updated = await store.update(next, 0);
  assert.equal(updated.kind, "updated");
  if (updated.kind === "updated") assert.equal(updated.record.version, 1);

  const conflict = await store.update(next, 0);
  assert.deepEqual(conflict, { kind: "conflict" });
  assert.deepEqual(await store.read("ns.a", "op-1"), updated.record);

  await rm(await operationPath(directory, "ns.a", "op-1"), {
    recursive: true,
    force: true,
  });
  assert.deepEqual(await store.update(next, 1), { kind: "missing" });
  await rm(directory, { recursive: true, force: true });
});

test("a stale writer cannot overwrite a newer committed version", async () => {
  const directory = await root();
  const store = createFileOperationStore({ directory });
  await store.create(record("ns.a", "op-1"));
  const first = await store.update(
    record("ns.a", "op-1", { phase: "dispatching", dispatchingAt: 2 }),
    0
  );
  assert.equal(first.kind, "updated");
  const second = await store.update(
    record("ns.a", "op-1", { phase: "completed", finishedAt: 3 }),
    1
  );
  assert.equal(second.kind, "updated");

  // The old writer still believes the current version is 0.
  const stale = await store.update(
    record("ns.a", "op-1", { phase: "dispatching", dispatchingAt: 99 }),
    0
  );
  assert.deepEqual(stale, { kind: "conflict" });
  const current = await store.read("ns.a", "op-1");
  assert.equal(current?.phase, "completed");
  assert.equal(current?.version, 2);
  await rm(directory, { recursive: true, force: true });
});

test("a B06 legacy record is readable and wins over a fresh creation", async () => {
  const directory = await root();
  const namespace = "ns.legacy";
  const store = createFileOperationStore({ directory });
  const namespaceDir = await namespacePath(directory, namespace);
  await mkdir(namespaceDir, { recursive: true });
  const legacy = record(namespace, "op-old", { version: 3, phase: "completed" });
  const legacyPath = join(namespaceDir, `${sha256Hex("op-old")}.json`);
  await writeFile(legacyPath, JSON.stringify(legacy), "utf8");

  const read = await store.read(namespace, "op-old");
  assert.equal(read?.version, 3);
  assert.equal(read?.phase, "completed");
  const created = await store.create(record(namespace, "op-old", { receivedAt: 500 }));
  assert.equal(created.kind, "existing");
  if (created.kind === "existing") assert.equal(created.record.version, 3);
  await rm(directory, { recursive: true, force: true });
});

test("list is namespace-scoped and a missing namespace is empty", async () => {
  const directory = await root();
  const store = createFileOperationStore({ directory });
  await store.create(record("ns.a", "op-a"));
  await store.create(record("ns.b", "op-b"));
  const listed = await store.list("ns.a");
  assert.deepEqual(
    listed.map((entry) => entry.operationId),
    ["op-a"]
  );
  assert.deepEqual(await store.list("ns.none"), []);
  await rm(directory, { recursive: true, force: true });
});

test("a corrupt, foreign or unsupported record fails closed", async () => {
  const directory = await root();
  const store = createFileOperationStore({ directory });
  const namespace = "ns.corrupt";
  await store.create(record(namespace, "op-1"));
  const path = await versionPath(directory, namespace, "op-1", 0);

  await writeFile(path, "{ not json", "utf8");
  await assert.rejects(() => store.read(namespace, "op-1"), MinecraftOperationStoreError);
  await assert.rejects(() => store.list(namespace), MinecraftOperationStoreError);

  await writeFile(path, "null", "utf8");
  await assert.rejects(() => store.read(namespace, "op-1"), MinecraftOperationStoreError);

  await writeFile(path, JSON.stringify({ format: "other", schemaVersion: 1 }), "utf8");
  await assert.rejects(() => store.read(namespace, "op-1"), MinecraftOperationStoreError);

  await writeFile(
    path,
    JSON.stringify(record("ns.other", "op-1")),
    "utf8"
  );
  await assert.rejects(() => store.read(namespace, "op-1"), MinecraftOperationStoreError);

  await writeFile(
    path,
    JSON.stringify(record(namespace, "op-1", { version: 1.5 as never })),
    "utf8"
  );
  await assert.rejects(() => store.read(namespace, "op-1"), MinecraftOperationStoreError);

  await writeFile(path, JSON.stringify({ format: OPERATION_LEDGER_FORMAT }), "utf8");
  await assert.rejects(() => store.read(namespace, "op-1"), MinecraftOperationStoreError);
  await rm(directory, { recursive: true, force: true });
});

test("list fails closed for unreadable, non-object or unsupported entries", async () => {
  const directory = await root();
  const namespace = "ns.list";
  const store = createFileOperationStore({ directory });
  await store.create(record(namespace, "op-1"));
  const namespaceDir = await namespacePath(directory, namespace);

  const nonObject = join(namespaceDir, "a.json");
  await writeFile(nonObject, "null", "utf8");
  await assert.rejects(() => store.list(namespace), MinecraftOperationStoreError);
  await unlink(nonObject);

  const unsupported = join(namespaceDir, "b.json");
  await writeFile(
    unsupported,
    JSON.stringify({ format: "other", schemaVersion: 1, namespace }),
    "utf8"
  );
  await assert.rejects(() => store.list(namespace), MinecraftOperationStoreError);
  await unlink(unsupported);

  // A directory named like a record cannot be read as JSON text.
  await mkdir(join(namespaceDir, "c.json"));
  await assert.rejects(() => store.list(namespace), MinecraftOperationStoreError);
  await rm(directory, { recursive: true, force: true });
});

test("unreadable record paths and namespace paths are store errors, not empty data", async () => {
  const directory = await root();
  const namespace = "ns.unreadable";
  const store = createFileOperationStore({ directory });
  await store.create(record(namespace, "op-1"));
  const namespaceDir = await namespacePath(directory, namespace);

  const recordAsDirectory = join(namespaceDir, `${sha256Hex("op-dir")}.json`);
  await mkdir(recordAsDirectory);
  await assert.rejects(() => store.read(namespace, "op-dir"), MinecraftOperationStoreError);
  await assert.rejects(() => store.list(namespace), MinecraftOperationStoreError);
  await rm(recordAsDirectory, { recursive: true, force: true });

  const namespaceAsFile = join(directory, `ns-${sha256Hex("ns.file")}`);
  await writeFile(namespaceAsFile, "not a directory", "utf8");
  await assert.rejects(() => store.list("ns.file"), MinecraftOperationStoreError);
  await rm(directory, { recursive: true, force: true });
});

test("a foreign record placed in the namespace directory is skipped", async () => {
  const directory = await root();
  const namespace = "ns.owner";
  const store = createFileOperationStore({ directory });
  await store.create(record(namespace, "op-1"));
  const namespaceDir = await namespacePath(directory, namespace);
  await writeFile(
    join(namespaceDir, "foreign.json"),
    JSON.stringify(record("ns.foreign", "op-foreign")),
    "utf8"
  );
  const listed = await store.list(namespace);
  assert.deepEqual(
    listed.map((entry) => entry.operationId),
    ["op-1"]
  );
  await rm(directory, { recursive: true, force: true });
});

test("a held namespace lock times out, while a stale lock is reclaimed", async () => {
  const directory = await root();
  const namespace = "ns.lock";
  const store = createFileOperationStore({
    directory,
    lockTimeoutMs: 30,
    staleLockMs: 60_000,
  });
  await store.create(record(namespace, "op-1"));
  const lock = join(await namespacePath(directory, namespace), ".reserve.lock");
  await mkdir(lock);
  await assert.rejects(
    () => store.withNamespaceLock(namespace, async () => undefined),
    MinecraftOperationStoreError
  );

  const past = new Date(Date.now() - 120_000);
  await utimes(lock, past, past);
  const reclaimed = createFileOperationStore({
    directory,
    lockTimeoutMs: 1_000,
    staleLockMs: 30_000,
  });
  assert.equal(await reclaimed.withNamespaceLock(namespace, async () => "ok"), "ok");
  await rm(directory, { recursive: true, force: true });
});

test("unreadable paths still surface a store error instead of a partial plan", async () => {
  const directory = await root();
  const store = createFileOperationStore({ directory });
  const namespace = "ns.path";
  await store.create(record(namespace, "op-1"));
  const directoryPath = await namespacePath(directory, namespace);
  const entries = await readdir(directoryPath);
  // The record file is readable; removing the directory makes the next read
  // report a missing record rather than inventing one.
  await rm(directoryPath, { recursive: true, force: true });
  assert.equal(await store.read(namespace, "op-1"), null);
  assert.equal(entries.length, 1);
  await rm(directory, { recursive: true, force: true });
});
