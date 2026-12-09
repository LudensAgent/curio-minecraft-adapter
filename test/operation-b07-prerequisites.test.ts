/**
 * B07 prerequisites R1, R2 and R6.
 *
 * The file store and ledger are the production implementations. R1 drives a
 * real stale-lock reclaim through two independent stores; R2 drives the real
 * L4 port with ambiguous binding identifiers and a B06 legacy record; R6
 * mutates the caller's input object after the ledger accepted it.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  AdapterEffectDeclaration,
  BaseImplementationIdentity,
} from "@ludensagent/execution/contracts";

import type {
  MinecraftAdapter,
  MinecraftActionResult,
  MinecraftBaseActionImplementation,
} from "../src/index.ts";
import { createFileOperationStore } from "../src/operations/file-store.ts";
import { sha256Hex } from "../src/operations/identity.ts";
import { createMinecraftOperationLedger } from "../src/operations/ledger.ts";
import {
  OPERATION_LEDGER_FORMAT,
  type MinecraftOperationLockGuard,
  type MinecraftOperationRecord,
  type MinecraftOperationStore,
  type MinecraftOperationWorld,
} from "../src/operations/types.ts";
import {
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

const IDENTITY: BaseImplementationIdentity = {
  registrationId: "reg.b07",
  providerRegistrationRevision: "rev.b07",
  bindingKey: "binding.b07",
  implementationId: "impl.minecraft.look",
  implementationVersion: "1.0.0",
};

const WORLD: MinecraftOperationWorld = {
  worldIdentity: "world.b07",
  worldGeneration: "gen-1",
  characterId: "Ludens",
  dimension: "overworld",
  sourceEpoch: 1,
  environmentRevision: "env",
  ownerId: "owner",
};

function receipt(overrides: Partial<MinecraftActionResult> = {}): MinecraftActionResult {
  return {
    actionId: "action-1",
    actionType: "look",
    status: "completed",
    acceptedAt: 1,
    startedAt: 2,
    returnedAt: 3,
    sourceEpoch: 1,
    environmentRevision: "env",
    worldIdentity: "world.b07",
    worldGeneration: "gen-1",
    ownerId: "owner-1",
    dimension: "overworld",
    target: null,
    inputs: {},
    sdkOutcome: "returned",
    observedOutcome: "confirmed",
    stopReason: null,
    expectedEffects: [],
    observedEffects: [],
    effectsKnown: true,
    attribution: "exact_target_effect",
    beforeCaptureId: null,
    afterCaptureId: null,
    sourceEventIds: [],
    eventSequences: [],
    evidenceRefs: [],
    resourceChanges: [],
    controlState: null,
    diagnostics: [],
    summary: "done",
    ...overrides,
  };
}

function legacyRecord(input: {
  readonly namespace: string;
  readonly binding: { readonly portId: string; readonly scopeId: string };
  readonly operationId: string;
  readonly effects?: readonly AdapterEffectDeclaration[];
  readonly result?: MinecraftActionResult;
}): MinecraftOperationRecord {
  return {
    format: OPERATION_LEDGER_FORMAT,
    schemaVersion: 1,
    namespace: input.namespace,
    binding: input.binding,
    operationId: input.operationId,
    implementation: IDENTITY,
    inputs: {},
    inputsFingerprint: null,
    effectFingerprint: sha256Hex("[]"),
    reservedEffects: input.effects ?? [],
    world: WORLD,
    phase: input.result === undefined ? "received" : "completed",
    actionId: input.result?.actionId ?? null,
    receivedAt: 1,
    dispatchingAt: input.result === undefined ? null : 2,
    finishedAt: input.result === undefined ? null : 3,
    result:
      input.result === undefined
        ? null
        : {
            operationId: input.operationId,
            status: "completed",
            summary: "legacy result",
            observedAt: 3,
            evidence: [],
            consumedEffects: [],
            effectsKnown: true,
          },
    consumption: {
      reserved: input.effects ?? [],
      consumed: [],
      unknown: false,
      settled: input.result !== undefined,
      settlementOutcome: input.result === undefined ? null : "completed",
      conflict: false,
    },
    evidence: [],
    diagnostics: [],
    version: 0,
  };
}

/** A store that pauses before committing one update. */
class PausingStore implements MinecraftOperationStore {
  private readonly base: MinecraftOperationStore;
  private readonly beforeUpdate: (record: MinecraftOperationRecord) => Promise<void>;

  constructor(
    base: MinecraftOperationStore,
    beforeUpdate: (record: MinecraftOperationRecord) => Promise<void>
  ) {
    this.base = base;
    this.beforeUpdate = beforeUpdate;
  }

  create = (record: MinecraftOperationRecord) => this.base.create(record);
  read = (namespace: string, operationId: string) =>
    this.base.read(namespace, operationId);
  remove = (namespace: string, operationId: string, version: number) =>
    this.base.remove(namespace, operationId, version);
  list = (namespace: string) => this.base.list(namespace);

  withNamespaceLock<T>(
    namespace: string,
    task: (guard: MinecraftOperationLockGuard) => Promise<T>
  ): Promise<T> {
    return this.base.withNamespaceLock(namespace, task);
  }

  async update(record: MinecraftOperationRecord, expectedVersion: number) {
    await this.beforeUpdate(record);
    return this.base.update(record, expectedVersion);
  }
}

test("R1: a paused holder that lost the lock cannot dispatch after a newer holder", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b07-race-"));
  const namespace = "ns.r1";
  const binding = { portId: "port.r1", scopeId: "scope.r1" };
  const shared = createFileOperationStore({
    directory,
    staleLockMs: 30,
    lockTimeoutMs: 2_000,
  });
  let releasePause: (() => void) | null = null;
  const pauseEntered = new Promise<void>((resolve) => {
    releasePause = resolve;
  });
  let timer: NodeJS.Timeout | null = null;
  const slow = new PausingStore(shared, async (record) => {
    if (record.phase !== "dispatching") return;
    releasePause?.();
    await new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 150);
    });
  });
  const fast = createFileOperationStore({
    directory,
    staleLockMs: 30,
    lockTimeoutMs: 2_000,
  });
  let ticks = 10_000;
  const ledger = (store: MinecraftOperationStore) =>
    createMinecraftOperationLedger({
      store,
      namespace,
      binding,
      readWorld: () => WORLD,
      now: () => (ticks += 1),
    });
  const calls: string[] = [];
  const request = {
    operationId: "op-r1-race",
    implementation: IDENTITY,
    inputs: {},
    reservedEffects: [] as AdapterEffectDeclaration[],
  };

  const paused = ledger(slow).invoke(request, async () => {
    calls.push("paused");
    return receipt();
  });
  await pauseEntered;
  const current = await ledger(fast).invoke(request, async () => {
    calls.push("current");
    return receipt();
  });
  const stale = await paused;
  if (timer) clearTimeout(timer);

  assert.deepEqual(calls, ["current"]);
  assert.equal(current.status, "completed");
  assert.equal(stale.status, "unknown");
  const record = await readFile(
    join(
      directory,
      `ns-${sha256Hex(namespace)}`,
      `op-${sha256Hex("op-r1-race")}`,
      "v2.json"
    ),
    "utf8"
  ).then((text) => JSON.parse(text) as MinecraftOperationRecord);
  assert.equal(record.phase, "completed");
  await rm(directory, { recursive: true, force: true });
});

test("R2: ambiguous binding identifiers never share a persistent namespace", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b07-binding-"));
  const calls: string[] = [];
  let adapter: MinecraftAdapter | null = null;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(): Promise<MinecraftActionResult> {
      calls.push("base");
      return adapter!.actions.look({ yaw: 0.25, pitch: 0.125 });
    },
  };
  const transport = createActionTransport();
  adapter = createActionAdapter(transport, {
    worldIdentity: WORLD.worldIdentity,
    worldGeneration: WORLD.worldGeneration,
    operationLedger: { directory },
    baseImplementations: [base],
  });
  await startActionAdapter(adapter, transport);

  const portA = adapter.getSkillAdapterPort({ portId: "a:b", scopeId: "c" });
  const portB = adapter.getSkillAdapterPort({ portId: "a", scopeId: "b:c" });
  const implA = await portA.getBaseImplementation(IDENTITY);
  const implB = await portB.getBaseImplementation(IDENTITY);
  assert.ok(implA && implB);

  const request = {
    operationId: "op-shared",
    implementation: IDENTITY,
    inputs: {},
    reservedEffects: [],
  };
  const first = await implA.invoke(request);
  assert.equal(first.status, "completed");
  const lookup = await portB.getOperationStatus?.("op-shared");
  assert.equal(lookup?.status, "unknown");
  assert.equal(lookup?.reason, "operation_not_found");
  const second = await implB.invoke(request);
  assert.equal(second.status, "completed");
  assert.equal(calls.length, 2);
  await adapter.shutdown();
  await rm(directory, { recursive: true, force: true });
});

test("R2: a B06 legacy namespace is migrated and never redelivered", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b07-legacy-"));
  const binding = { portId: "port.legacy", scopeId: "scope.legacy" };
  const prefix = "minecraft-mineflayer";
  const legacyNamespace = `${prefix}:${binding.portId}:${binding.scopeId}`;
  const legacyDirectory = join(directory, `ns-${sha256Hex(legacyNamespace)}`);
  await mkdir(legacyDirectory, { recursive: true });
  const stored = legacyRecord({
    namespace: legacyNamespace,
    binding,
    operationId: "op-legacy-once",
    result: receipt(),
  });
  await writeFile(
    join(legacyDirectory, `${sha256Hex("op-legacy-once")}.json`),
    JSON.stringify(stored),
    "utf8"
  );

  let calls = 0;
  let adapter: MinecraftAdapter | null = null;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(): Promise<MinecraftActionResult> {
      calls += 1;
      return adapter!.actions.look({ yaw: 0.25, pitch: 0.125 });
    },
  };
  const transport = createActionTransport();
  adapter = createActionAdapter(transport, {
    worldIdentity: WORLD.worldIdentity,
    worldGeneration: WORLD.worldGeneration,
    operationLedger: { directory },
    baseImplementations: [base],
  });
  await startActionAdapter(adapter, transport);

  const port = adapter.getSkillAdapterPort(binding);
  const lookup = await port.getOperationStatus?.("op-legacy-once");
  assert.equal(lookup?.status, "known");
  assert.equal(lookup?.result?.status, "completed");
  const implementation = await port.getBaseImplementation(IDENTITY);
  assert.ok(implementation);
  const replayed = await implementation.invoke({
    operationId: "op-legacy-once",
    implementation: IDENTITY,
    inputs: {},
    reservedEffects: [],
  });
  assert.equal(replayed.status, "completed");
  assert.equal(calls, 0, "a migrated legacy operation must not dispatch again");

  const newNamespace = JSON.stringify([
    "ludens.minecraft-operation",
    prefix,
    binding.portId,
    binding.scopeId,
  ]);
  const namespaceDirectory = join(directory, `ns-${sha256Hex(newNamespace)}`);
  const operations = (await readdir(namespaceDirectory)).filter((entry) =>
    entry.startsWith("op-")
  );
  assert.equal(operations.length, 1);
  await adapter.shutdown();
  await rm(directory, { recursive: true, force: true });
});

test("R2: a collided legacy namespace does not disclose another binding", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b07-collision-"));
  const bindingA = { portId: "a:b", scopeId: "c" };
  const bindingB = { portId: "a", scopeId: "b:c" };
  const prefix = "minecraft-mineflayer";
  const legacyNamespace = `${prefix}:a:b:c`;
  const legacyDirectory = join(directory, `ns-${sha256Hex(legacyNamespace)}`);
  await mkdir(legacyDirectory, { recursive: true });
  await writeFile(
    join(legacyDirectory, `${sha256Hex("op-collision")}.json`),
    JSON.stringify(
      legacyRecord({
        namespace: legacyNamespace,
        binding: bindingA,
        operationId: "op-collision",
        result: receipt(),
      })
    ),
    "utf8"
  );

  let adapter: MinecraftAdapter | null = null;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(): Promise<MinecraftActionResult> {
      return adapter!.actions.look({ yaw: 0.25, pitch: 0.125 });
    },
  };
  const transport = createActionTransport();
  adapter = createActionAdapter(transport, {
    worldIdentity: WORLD.worldIdentity,
    worldGeneration: WORLD.worldGeneration,
    operationLedger: { directory },
    baseImplementations: [base],
  });
  await startActionAdapter(adapter, transport);
  const portB = adapter.getSkillAdapterPort(bindingB);
  const lookup = await portB.getOperationStatus?.("op-collision");
  assert.equal(lookup?.status, "unknown");
  assert.equal(lookup?.reason, "operation_not_found");
  await adapter.shutdown();
  await rm(directory, { recursive: true, force: true });
});

test("R6: fingerprint, stored record and execution share one frozen snapshot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b07-snapshot-"));
  const store = createFileOperationStore({ directory });
  const namespace = "ns.r6";
  const binding = { portId: "port.r6", scopeId: "scope.r6" };
  const ledger = createMinecraftOperationLedger({
    store,
    namespace,
    binding,
    readWorld: () => WORLD,
    now: () => 10,
  });
  const inputs: Record<string, unknown> = { x: 1 };
  let observed: Readonly<Record<string, unknown>> | null = null;
  const result = await ledger.invoke(
    {
      operationId: "op-snapshot",
      implementation: IDENTITY,
      inputs,
      reservedEffects: [],
    },
    async (snapshot) => {
      inputs.x = 99;
      observed = snapshot.inputs;
      assert.throws(() => {
        (snapshot.inputs as { x: number }).x = 5;
      }, TypeError);
      return receipt();
    }
  );
  assert.equal(result.status, "completed");
  assert.deepEqual(observed, { x: 1 });
  const record = await store.read(namespace, "op-snapshot");
  assert.deepEqual(record?.inputs, { x: 1 });
  await rm(directory, { recursive: true, force: true });
});
