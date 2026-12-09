/**
 * Ledger failure and conflict branches. The in-memory store is a controllable
 * seam that keeps the production ledger decisions unchanged.
 */

import assert from "node:assert/strict";
import test from "node:test";

import type {
  AdapterEffectDeclaration,
  BaseImplementationIdentity,
} from "@ludensagent/execution/contracts";

import type { MinecraftActionResult } from "../src/actions/types.ts";
import { createMinecraftOperationLedger } from "../src/operations/ledger.ts";
import type {
  MinecraftOperationRecord,
  MinecraftOperationStore,
  MinecraftOperationWorld,
} from "../src/operations/types.ts";

const BINDING = { portId: "port", scopeId: "scope" };
const IDENTITY: BaseImplementationIdentity = {
  registrationId: "reg",
  providerRegistrationRevision: "rev",
  bindingKey: "binding",
  implementationId: "impl",
  implementationVersion: "1",
};
const WORLD: MinecraftOperationWorld = {
  worldIdentity: "world",
  worldGeneration: "gen",
  characterId: "Ludens",
  dimension: "overworld",
  sourceEpoch: 1,
  environmentRevision: "env",
  ownerId: "owner",
};

class MemoryStore implements MinecraftOperationStore {
  readonly records = new Map<string, MinecraftOperationRecord>();
  readonly faults = {
    read: false,
    create: false,
    update: false,
    list: false,
    lock: false,
  };

  private key(namespace: string, operationId: string): string {
    return `${namespace}\u0000${operationId}`;
  }

  async create(record: MinecraftOperationRecord) {
    if (this.faults.create) throw new Error("create failed");
    const key = this.key(record.namespace, record.operationId);
    const existing = this.records.get(key);
    if (existing !== undefined) {
      return { kind: "existing" as const, record: structuredClone(existing) };
    }
    this.records.set(key, structuredClone(record));
    return { kind: "created" as const };
  }

  async read(namespace: string, operationId: string) {
    if (this.faults.read) throw new Error("read failed");
    const record = this.records.get(this.key(namespace, operationId));
    return record === undefined ? null : structuredClone(record);
  }

  async update(record: MinecraftOperationRecord, expectedVersion: number) {
    if (this.faults.update) throw new Error("update failed");
    const key = this.key(record.namespace, record.operationId);
    const current = this.records.get(key);
    if (current === undefined) return { kind: "missing" as const };
    if (current.version !== expectedVersion) return { kind: "conflict" as const };
    const next = { ...structuredClone(record), version: expectedVersion + 1 };
    this.records.set(key, next);
    return { kind: "updated" as const, record: structuredClone(next) };
  }

  async list(namespace: string) {
    if (this.faults.list) throw new Error("list failed");
    return [...this.records.values()]
      .filter((record) => record.namespace === namespace)
      .map((record) => structuredClone(record));
  }

  async remove(namespace: string, operationId: string, version: number) {
    const key = this.key(namespace, operationId);
    const current = this.records.get(key);
    if (current !== undefined && current.version === version) this.records.delete(key);
  }

  async withNamespaceLock<T>(
    _namespace: string,
    task: (guard: { held(): Promise<boolean> }) => Promise<T>
  ): Promise<T> {
    if (this.faults.lock) throw new Error("lock failed");
    return task({ held: async () => true });
  }
}

function ledger(
  store: MemoryStore,
  overrides: {
    readWorld?: () => MinecraftOperationWorld | null;
    effectLimits?: readonly AdapterEffectDeclaration[];
    now?: () => number;
  } = {}
) {
  return createMinecraftOperationLedger({
    store,
    namespace: "ns",
    binding: BINDING,
    readWorld: overrides.readWorld ?? (() => WORLD),
    now: overrides.now ?? (() => 100),
    effectLimits:
      overrides.effectLimits ?? [
        { effectKey: "block:edit", amount: 10 },
        { effectKey: "item:snowball", amount: 10 },
      ],
  });
}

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
    summary: "ok",
    ...overrides,
  };
}

const INVOKE = {
  implementation: IDENTITY,
  inputs: { a: 1 },
  reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
};

test("reserve fails closed for missing identity, invalid declarations, unsupported keys and store faults", async () => {
  const store = new MemoryStore();
  const noWorld = ledger(store, { readWorld: () => null });
  assert.equal((await noWorld.reserve({ operationId: "op", implementation: IDENTITY, effects: [] })).kind, "unsupported");

  const noLimits = ledger(store, { effectLimits: [] });
  assert.equal(
    (
      await noLimits.reserve({
        operationId: "op",
        implementation: IDENTITY,
        effects: [{ effectKey: "block:edit", amount: 1 }],
      })
    ).kind,
    "unsupported"
  );

  const normal = ledger(store);
  assert.equal(
    (
      await normal.reserve({
        operationId: "op",
        implementation: IDENTITY,
        effects: [{ effectKey: "item:unknown", amount: 1 }],
      })
    ).kind,
    "unsupported"
  );
  assert.equal(
    (
      await normal.reserve({
        operationId: "op",
        implementation: IDENTITY,
        effects: "invalid" as never,
      })
    ).kind,
    "rejected"
  );

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    normal.reserve({
      operationId: "op",
      implementation: IDENTITY,
      effects: [],
      signal: aborted.signal,
    })
  );

  store.faults.list = true;
  assert.equal(
    (
      await normal.reserve({
        operationId: "op-new",
        implementation: IDENTITY,
        effects: [{ effectKey: "block:edit", amount: 1 }],
      })
    ).kind,
    "rejected"
  );
});

test("reserve is idempotent only for the same identity, effects and world", async () => {
  const store = new MemoryStore();
  let world = WORLD;
  const subject = ledger(store, { readWorld: () => world });
  const effects = [{ effectKey: "block:edit", amount: 1 }];
  assert.deepEqual(
    await subject.reserve({ operationId: "op-idem", implementation: IDENTITY, effects }),
    { kind: "reserved" }
  );
  assert.deepEqual(
    await subject.reserve({ operationId: "op-idem", implementation: IDENTITY, effects }),
    { kind: "reserved" }
  );
  assert.equal(
    (
      await subject.reserve({
        operationId: "op-idem",
        implementation: { ...IDENTITY, implementationVersion: "2" },
        effects,
      })
    ).kind,
    "rejected"
  );
  assert.equal(
    (
      await subject.reserve({
        operationId: "op-idem",
        implementation: IDENTITY,
        effects: [{ effectKey: "block:edit", amount: 2 }],
      })
    ).kind,
    "rejected"
  );
  world = { ...WORLD, characterId: "Other" };
  assert.equal(
    (
      await subject.reserve({ operationId: "op-idem", implementation: IDENTITY, effects })
    ).kind,
    "rejected"
  );
});

test("reserve re-reads a record created concurrently under the namespace lock", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  const originalCreate = store.create.bind(store);
  store.create = async (record: MinecraftOperationRecord) => {
    // Simulate a competing process that won the atomic create.
    store.records.set(`${record.namespace}\u0000${record.operationId}`, {
      ...structuredClone(record),
      implementation: { ...IDENTITY, implementationVersion: "9" },
    });
    return originalCreate(record);
  };
  const reply = await subject.reserve({
    operationId: "op-race",
    implementation: IDENTITY,
    effects: [{ effectKey: "block:edit", amount: 1 }],
  });
  assert.equal(reply.kind, "rejected");
});

test("invoke rejects unsafe requests before touching the ledger", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(
    (
      await subject.invoke({ operationId: "op", ...INVOKE, signal: aborted.signal }, async () =>
        receipt()
      )
    ).error?.code,
    "aborted_before_dispatch"
  );
  const noWorld = ledger(store, { readWorld: () => null });
  const rejected = await noWorld.invoke({ operationId: "op", ...INVOKE }, async () => receipt());
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.error?.code, "identity_unverified");

  assert.equal(
    (
      await subject.invoke(
        { operationId: "op", ...INVOKE, inputs: null as never },
        async () => receipt()
      )
    ).error?.code,
    "invalid_input"
  );
  assert.equal(
    (
      await subject.invoke(
        { operationId: "op", ...INVOKE, reservedEffects: "bad" as never },
        async () => receipt()
      )
    ).error?.code,
    "invalid_input"
  );
});

test("invoke fails closed when the ledger cannot be read or written", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  store.faults.read = true;
  const readFailure = await subject.invoke({ operationId: "op-read", ...INVOKE }, async () =>
    receipt()
  );
  assert.equal(readFailure.status, "unknown");
  assert.equal(readFailure.error?.code, "ledger_unavailable");

  store.faults.read = false;
  store.faults.create = true;
  const createFailure = await subject.invoke({ operationId: "op-create", ...INVOKE }, async () =>
    receipt()
  );
  assert.equal(createFailure.error?.code, "ledger_unavailable");
});

test("invoke detects identity, input, effect and world conflicts without dispatch", async () => {
  const store = new MemoryStore();
  let world = WORLD;
  const subject = ledger(store, { readWorld: () => world });
  let runs = 0;
  const run = async () => {
    runs += 1;
    return receipt();
  };
  await subject.invoke({ operationId: "op-mismatch", ...INVOKE }, run);

  const otherImplementation = await subject.invoke(
    {
      operationId: "op-mismatch",
      ...INVOKE,
      implementation: { ...IDENTITY, implementationVersion: "2" },
    },
    run
  );
  assert.equal(otherImplementation.error?.code, "operation_conflict");

  const otherInputs = await subject.invoke(
    { operationId: "op-mismatch", ...INVOKE, inputs: { a: 2 } },
    run
  );
  assert.equal(otherInputs.error?.code, "operation_conflict");

  const otherEffects = await subject.invoke(
    {
      operationId: "op-mismatch",
      ...INVOKE,
      reservedEffects: [{ effectKey: "block:edit", amount: 2 }],
    },
    run
  );
  assert.equal(otherEffects.error?.code, "operation_conflict");

  world = { ...WORLD, worldGeneration: "gen-2" };
  const changedWorld = await subject.invoke({ operationId: "op-mismatch", ...INVOKE }, run);
  assert.equal(changedWorld.error?.code, "world_changed");
  assert.equal(runs, 1);
});

test("invoke keeps the dispatch fact when the run throws or the receipt cannot be persisted", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  const thrown = await subject.invoke({ operationId: "op-throw", ...INVOKE }, async () => {
    throw new Error("dispatch exploded");
  });
  assert.equal(thrown.status, "unknown");
  assert.equal(thrown.error?.code, "operation_unknown");

  const originalUpdate = store.update.bind(store);
  let updates = 0;
  store.update = async (record, expectedVersion) => {
    updates += 1;
    if (updates === 2) throw new Error("receipt write failed");
    return originalUpdate(record, expectedVersion);
  };
  const writeFailure = await subject.invoke({ operationId: "op-write", ...INVOKE }, async () =>
    receipt()
  );
  assert.equal(writeFailure.status, "unknown");
  assert.equal(writeFailure.error?.code, "ledger_write_failed");
  store.update = originalUpdate;

  const lookup = await subject.lookup("op-write");
  assert.deepEqual(lookup, {
    status: "unknown",
    reason: "dispatch_result_unknown",
  });
});

test("invoke returns a result persisted by a competing writer", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  const originalUpdate = store.update.bind(store);
  let calls = 0;
  store.update = async (record, expectedVersion) => {
    calls += 1;
    if (calls === 2) {
      const key = `${record.namespace}\u0000${record.operationId}`;
      const stored = store.records.get(key)!;
      store.records.set(key, {
        ...stored,
        phase: "completed",
        result: {
          operationId: record.operationId,
          status: "completed",
          summary: "competing result",
          observedAt: 9,
          evidence: [],
          consumedEffects: [],
          effectsKnown: true,
        },
        version: expectedVersion + 1,
      });
      return { kind: "conflict" as const };
    }
    return originalUpdate(record, expectedVersion);
  };
  const result = await subject.invoke({ operationId: "op-race", ...INVOKE }, async () =>
    receipt()
  );
  assert.equal(result.summary, "competing result");
});

test("receipt mapping separates target status, item consumption and block edits", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  const mine = await subject.invoke(
    {
      operationId: "op-mine",
      implementation: IDENTITY,
      inputs: { position: { x: 1, y: 2, z: 3 } },
      reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
    },
    async () =>
      receipt({
        actionType: "mine_cell",
        target: { position: { x: 1, y: 2, z: 3 } },
        observedOutcome: "confirmed",
        attribution: "exact_target_effect",
      })
  );
  assert.equal(mine.status, "completed");
  assert.deepEqual(mine.consumedEffects, [{ effectKey: "block:edit", amount: 1 }]);

  const use = await subject.invoke(
    {
      operationId: "op-use",
      implementation: IDENTITY,
      inputs: { item: "snowball", target: { kind: "self" } },
      reservedEffects: [{ effectKey: "item:snowball", amount: 1 }],
    },
    async () =>
      receipt({
        actionType: "use_item",
        target: { kind: "self" },
        inputs: { item: "snowball" },
        resourceChanges: [
          { item: "snowball", before: 2, after: 1, delta: -1 },
          { item: "dirt", before: 1, after: 2, delta: 1 },
        ],
      })
  );
  assert.deepEqual(use.consumedEffects, [{ effectKey: "item:snowball", amount: 1 }]);

  const partial = await subject.invoke(
    {
      operationId: "op-partial",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    },
    async () => receipt({ actionType: "look", status: "partial", effectsKnown: true })
  );
  assert.equal(partial.status, "failed");

  const unknownBoundary = await subject.invoke(
    {
      operationId: "op-boundary",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    },
    async () => receipt({ actionType: "look", status: "cancelled", effectsKnown: false })
  );
  assert.equal(unknownBoundary.status, "cancelled");
  assert.equal(unknownBoundary.effectsKnown, false);
});

test("a definite no-side-effect rejection releases its reservation", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  await subject.invoke(
    { operationId: "op-reject", ...INVOKE },
    async () =>
      receipt({
        actionType: "mine_cell",
        status: "rejected",
        sdkOutcome: "not_invoked",
        observedOutcome: "not_observed",
        attribution: "not_observed",
        effectsKnown: true,
      })
  );
  const record = [...store.records.values()][0]!;
  assert.equal(record.consumption.settled, true);
  assert.equal(record.consumption.settlementOutcome, "rejected");
  assert.deepEqual(record.consumption.consumed, []);
});

test("lookup reports not found, world changes and unreadable storage", async () => {
  const store = new MemoryStore();
  let world: MinecraftOperationWorld | null = WORLD;
  const subject = ledger(store, { readWorld: () => world });
  assert.deepEqual(await subject.lookup("missing"), {
    status: "unknown",
    reason: "operation_not_found",
  });
  await subject.invoke({ operationId: "op-lookup", ...INVOKE }, async () => receipt());

  world = null;
  assert.deepEqual(await subject.lookup("op-lookup"), {
    status: "unknown",
    reason: "world_identity_unavailable",
  });
  world = WORLD;
  store.faults.read = true;
  const unreadable = await subject.lookup("op-lookup");
  assert.equal(unreadable.status, "unknown");
  assert.match(unreadable.reason ?? "", /unreadable/);
  store.faults.read = false;

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(subject.lookup("op-lookup", aborted.signal));
});

test("settle is idempotent, records conflicts and never turns unknown into zero", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  await subject.invoke(
    { operationId: "op-settle", ...INVOKE },
    async () => receipt({ effectsKnown: false })
  );
  await subject.settle({
    operationId: "op-settle",
    reserved: INVOKE.reservedEffects,
    consumed: [],
    outcome: "completed",
  });
  let record = store.records.values().next().value as MinecraftOperationRecord;
  assert.equal(record.consumption.settled, true);
  assert.equal(record.consumption.unknown, true);
  assert.deepEqual(record.consumption.consumed, []);

  // Same settlement is a no-op.
  await subject.settle({
    operationId: "op-settle",
    reserved: INVOKE.reservedEffects,
    consumed: [],
    outcome: "completed",
  });
  record = store.records.values().next().value as MinecraftOperationRecord;
  assert.equal(record.consumption.conflict, false);

  // A different settlement keeps the original and records a conflict.
  await subject.settle({
    operationId: "op-settle",
    reserved: [{ effectKey: "block:edit", amount: 1 }],
    consumed: [{ effectKey: "block:edit", amount: 1 }],
    outcome: "completed",
  });
  record = store.records.values().next().value as MinecraftOperationRecord;
  assert.equal(record.consumption.conflict, true);
  assert.equal(record.consumption.settlementOutcome, "completed");
  assert.deepEqual(record.consumption.consumed, []);

  // Invalid declarations are recorded as a conflict instead of applied.
  await subject.settle({
    operationId: "op-settle",
    reserved: "bad" as never,
    consumed: [],
    outcome: "unknown",
  });
  record = store.records.values().next().value as MinecraftOperationRecord;
  assert.equal(record.consumption.conflict, true);
});

test("settle keeps the ledger's own consumption when the request disagrees", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  await subject.invoke({ operationId: "op-consume", ...INVOKE }, async () =>
    receipt({ actionType: "mine_cell", target: { position: { x: 0, y: 0, z: 0 } } })
  );
  await subject.settle({
    operationId: "op-consume",
    reserved: [{ effectKey: "block:edit", amount: 2 }],
    consumed: [{ effectKey: "item:snowball", amount: 3 }],
    outcome: "completed",
  });
  const record = store.records.values().next().value as MinecraftOperationRecord;
  assert.deepEqual(record.consumption.reserved, [{ effectKey: "block:edit", amount: 1 }]);
  assert.deepEqual(record.consumption.consumed, [{ effectKey: "block:edit", amount: 1 }]);
  assert.equal(record.consumption.conflict, true);
});

test("failed and unknown receipts map directly, and several consumed effects stay sorted", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  const failed = await subject.invoke(
    { operationId: "op-failed", implementation: IDENTITY, inputs: {}, reservedEffects: [] },
    async () => receipt({ actionType: "look", status: "failed", stopReason: "sdk_error" })
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.error?.code, "sdk_error");

  const unknown = await subject.invoke(
    { operationId: "op-unknown-status", implementation: IDENTITY, inputs: {}, reservedEffects: [] },
    async () => receipt({ actionType: "look", status: "unknown", effectsKnown: false })
  );
  assert.equal(unknown.status, "unknown");

  const partialUnknown = await subject.invoke(
    { operationId: "op-partial-unknown", implementation: IDENTITY, inputs: {}, reservedEffects: [] },
    async () => receipt({ actionType: "look", status: "partial", effectsKnown: false })
  );
  assert.equal(partialUnknown.status, "unknown");

  const multi = await subject.invoke(
    {
      operationId: "op-multi",
      implementation: IDENTITY,
      inputs: { item: "dirt", target: { kind: "block", position: { x: 0, y: 0, z: 0 } } },
      reservedEffects: [
        { effectKey: "block:edit", amount: 1 },
        { effectKey: "item:dirt", amount: 1 },
      ],
    },
    async () =>
      receipt({
        actionType: "use_item",
        target: { kind: "block", position: { x: 0, y: 0, z: 0 } },
        inputs: { item: "dirt" },
        resourceChanges: [{ item: "dirt", before: 2, after: 1, delta: -1 }],
      })
  );
  assert.deepEqual(multi.consumedEffects, [
    { effectKey: "block:edit", amount: 1 },
    { effectKey: "item:dirt", amount: 1 },
  ]);
});

test("settled consumption and an unknown boundary count against the reservation line", async () => {
  const store = new MemoryStore();
  const subject = ledger(store, {
    effectLimits: [{ effectKey: "block:edit", amount: 2 }],
  });
  await subject.invoke(
    {
      operationId: "op-spent",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
    },
    async () =>
      receipt({ actionType: "mine_cell", target: { position: { x: 0, y: 0, z: 0 } } })
  );
  await subject.settle({
    operationId: "op-spent",
    reserved: [{ effectKey: "block:edit", amount: 1 }],
    consumed: [{ effectKey: "block:edit", amount: 1 }],
    outcome: "completed",
  });
  // One unit is consumed, one remains available.
  assert.equal(
    (
      await subject.reserve({
        operationId: "op-next",
        implementation: IDENTITY,
        effects: [{ effectKey: "block:edit", amount: 1 }],
      })
    ).kind,
    "reserved"
  );
  // The consumed unit still counts; a second unit would exceed the limit.
  assert.equal(
    (
      await subject.reserve({
        operationId: "op-next-two",
        implementation: IDENTITY,
        effects: [{ effectKey: "block:edit", amount: 2 }],
      })
    ).kind,
    "rejected"
  );

  // An unknown boundary conservatively holds its whole reservation.
  await subject.invoke(
    {
      operationId: "op-unknown-spend",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
    },
    async () => receipt({ effectsKnown: false })
  );
  await subject.settle({
    operationId: "op-unknown-spend",
    reserved: [{ effectKey: "block:edit", amount: 1 }],
    consumed: [],
    outcome: "unknown",
  });
  // consumed 1 + unknown reservation 1 = 2, so one more unit is impossible.
  assert.equal(
    (
      await subject.reserve({
        operationId: "op-after-unknown",
        implementation: IDENTITY,
        effects: [{ effectKey: "block:edit", amount: 1 }],
      })
    ).kind,
    "rejected"
  );
});

test("an operation record that disappears during the claim is reported unavailable", async () => {
  const store = new MemoryStore();
  let reads = 0;
  const originalRead = store.read.bind(store);
  store.read = async (namespace, operationId) => {
    reads += 1;
    if (reads >= 2) return null;
    return originalRead(namespace, operationId);
  };
  const subject = ledger(store);
  let ran = false;
  const result = await subject.invoke({ operationId: "op-vanish", ...INVOKE }, async () => {
    ran = true;
    return receipt();
  });
  assert.equal(result.error?.code, "ledger_unavailable");
  assert.equal(ran, false);
});

test("a result write conflict with no competing result stays unknown", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  const originalUpdate = store.update.bind(store);
  let updates = 0;
  store.update = async (record, expectedVersion) => {
    updates += 1;
    // Every terminal-write attempt conflicts while no competing result exists.
    if (updates >= 2) return { kind: "conflict" as const };
    return originalUpdate(record, expectedVersion);
  };
  const result = await subject.invoke({ operationId: "op-lost", ...INVOKE }, async () =>
    receipt()
  );
  assert.equal(result.status, "unknown");
  assert.equal(result.error?.code, "ledger_write_failed");
  assert.equal(updates, 4);
});

test("a transient result write conflict retries without losing the receipt", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  const originalUpdate = store.update.bind(store);
  let updates = 0;
  store.update = async (record, expectedVersion) => {
    updates += 1;
    if (updates === 2) return { kind: "conflict" as const };
    return originalUpdate(record, expectedVersion);
  };
  const result = await subject.invoke({ operationId: "op-retry", ...INVOKE }, async () =>
    receipt()
  );
  assert.equal(result.status, "completed");
  assert.equal(updates, 3);
});

test("long summaries and rich evidence stay bounded and attributed", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  const result = await subject.invoke(
    {
      operationId: "op-evidence",
      implementation: IDENTITY,
      inputs: { item: "" },
      reservedEffects: [],
    },
    async () =>
      receipt({
        actionType: "use_item",
        target: { kind: "self" },
        summary: "x".repeat(2_000),
        beforeCaptureId: "before",
        afterCaptureId: "after",
        sourceEventIds: ["event-1", "event-2"],
        evidenceRefs: ["readback:plain", "no-colon"],
      })
  );
  assert.ok(result.summary.length <= 1_024);
  assert.ok(result.evidence.some((entry) => entry.ref === "capture:before"));
  assert.ok(result.evidence.some((entry) => entry.ref === "capture:after"));
  assert.ok(result.evidence.some((entry) => entry.ref === "event:event-1"));
  assert.ok(result.evidence.some((entry) => entry.ref === "action:action-1"));
  assert.ok(result.evidence.some((entry) => entry.kind === "evidence"));
  assert.deepEqual(result.consumedEffects, []);
});

test("empty declarations, unusable limits and non-Error store faults are handled", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  assert.deepEqual(
    await subject.reserve({ operationId: "op-empty", implementation: IDENTITY, effects: [] }),
    { kind: "reserved" }
  );
  const badLimits = ledger(store, {
    effectLimits: [{ effectKey: "", amount: 0 }],
  });
  assert.equal(
    (
      await badLimits.reserve({
        operationId: "op-bad-limits",
        implementation: IDENTITY,
        effects: [{ effectKey: "block:edit", amount: 1 }],
      })
    ).kind,
    "unsupported"
  );

  const stringStore = new MemoryStore();
  stringStore.list = async () => {
    throw "list exploded";
  };
  const stringSubject = ledger(stringStore);
  const reply = await stringSubject.reserve({
    operationId: "op-string",
    implementation: IDENTITY,
    effects: [{ effectKey: "block:edit", amount: 1 }],
  });
  assert.equal(reply.kind, "rejected");
  if (reply.kind === "rejected") assert.match(reply.reason, /list exploded/);

  const invokeStore = new MemoryStore();
  invokeStore.read = async () => {
    throw "read exploded";
  };
  const invokeSubject = ledger(invokeStore);
  const result = await invokeSubject.invoke({ operationId: "op-string", ...INVOKE }, async () =>
    receipt()
  );
  assert.equal(result.error?.code, "ledger_unavailable");
});

test("a create race with a conflicting record is rejected before dispatch", async () => {
  const store = new MemoryStore();
  const originalCreate = store.create.bind(store);
  store.create = async (record) => {
    const conflicting = {
      ...structuredClone(record),
      implementation: { ...IDENTITY, implementationVersion: "9" },
    };
    store.records.set(`${record.namespace}\u0000${record.operationId}`, conflicting);
    return originalCreate(record);
  };
  const subject = ledger(store);
  let ran = false;
  const result = await subject.invoke({ operationId: "op-create-race", ...INVOKE }, async () => {
    ran = true;
    return receipt();
  });
  assert.equal(result.error?.code, "operation_conflict");
  assert.equal(ran, false);
});

test("a dispatch throw with a failed diagnostic write still stays unknown", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  const originalUpdate = store.update.bind(store);
  let updates = 0;
  store.update = async (record, expectedVersion) => {
    updates += 1;
    if (updates >= 2) throw new Error("diagnostic write failed");
    return originalUpdate(record, expectedVersion);
  };
  const result = await subject.invoke({ operationId: "op-throw-write", ...INVOKE }, async () => {
    throw new Error("dispatch exploded");
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.error?.code, "operation_unknown");
});

test("a received operation reports not dispatched on lookup", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  await subject.reserve({
    operationId: "op-received",
    implementation: IDENTITY,
    effects: [{ effectKey: "block:edit", amount: 1 }],
  });
  assert.deepEqual(await subject.lookup("op-received"), {
    status: "unknown",
    reason: "operation_not_dispatched",
  });
});

test("the reservation line ignores another world and a concurrently listed same id", async () => {
  const store = new MemoryStore();
  let world: MinecraftOperationWorld = { ...WORLD, worldGeneration: "gen-2" };
  const subject = ledger(store, {
    readWorld: () => world,
    effectLimits: [{ effectKey: "block:edit", amount: 1 }],
  });
  await subject.invoke(
    {
      operationId: "op-other-world",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
    },
    async () => receipt()
  );
  world = WORLD;
  assert.deepEqual(
    await subject.reserve({
      operationId: "op-this-world",
      implementation: IDENTITY,
      effects: [{ effectKey: "block:edit", amount: 1 }],
    }),
    { kind: "reserved" }
  );

  // A record that appears in list() after the existing check is skipped.
  const racing = new MemoryStore();
  const seeder = ledger(racing);
  await seeder.reserve({
    operationId: "op-race-list",
    implementation: IDENTITY,
    effects: [{ effectKey: "block:edit", amount: 1 }],
  });
  const originalRead = racing.read.bind(racing);
  let reads = 0;
  racing.read = async (namespace, operationId) => {
    reads += 1;
    if (reads === 1) return null;
    return originalRead(namespace, operationId);
  };
  const racingSubject = ledger(racing, {
    effectLimits: [{ effectKey: "block:edit", amount: 1 }],
  });
  assert.equal(
    (
      await racingSubject.reserve({
        operationId: "op-race-list",
        implementation: IDENTITY,
        effects: [{ effectKey: "block:edit", amount: 1 }],
      })
    ).kind,
    "reserved"
  );
});

test("invoke enforces a controlled effect limit even without a prior reserve", async () => {
  const store = new MemoryStore();
  const subject = ledger(store, {
    effectLimits: [{ effectKey: "block:edit", amount: 1 }],
  });
  const first = await subject.invoke(
    {
      operationId: "op-cap-1",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
    },
    async () => receipt()
  );
  assert.equal(first.status, "completed");

  let ran = false;
  const second = await subject.invoke(
    {
      operationId: "op-cap-2",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
    },
    async () => {
      ran = true;
      return receipt();
    }
  );
  assert.equal(second.status, "rejected");
  assert.equal(second.error?.code, "effect_budget_exhausted");
  assert.equal(ran, false);

  // An unsupported key is estimated, not blocked by invoke.
  const estimated = await subject.invoke(
    {
      operationId: "op-cap-3",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [{ effectKey: "item:snowball", amount: 1 }],
    },
    async () => receipt({ inputs: { item: "snowball" } })
  );
  assert.equal(estimated.status, "completed");

  // The budget-rejected record released its reservation; after the blocking
  // operation is settled, the line is free again even without a settle for
  // the rejected operation.
  await subject.settle({
    operationId: "op-cap-1",
    reserved: [{ effectKey: "block:edit", amount: 1 }],
    consumed: [],
    outcome: "completed",
  });
  const recovered = await subject.invoke(
    {
      operationId: "op-cap-4",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
    },
    async () => receipt()
  );
  assert.equal(recovered.status, "completed");
});

test("a budget rejection whose release cannot be persisted reports the reservation as held", async () => {
  const store = new MemoryStore();
  const originalUpdate = store.update.bind(store);
  store.update = async (record, expectedVersion) => {
    // The budget-release write is the only received+settled transition.
    if (record.phase === "received" && record.consumption.settled) {
      return { kind: "conflict" as const };
    }
    return originalUpdate(record, expectedVersion);
  };
  const subject = ledger(store, {
    effectLimits: [{ effectKey: "block:edit", amount: 1 }],
  });
  const effect = [{ effectKey: "block:edit" as const, amount: 1 }];
  await subject.invoke(
    { operationId: "op-release-a", implementation: IDENTITY, inputs: {}, reservedEffects: effect },
    async () => receipt()
  );
  const rejected = await subject.invoke(
    { operationId: "op-release-b", implementation: IDENTITY, inputs: {}, reservedEffects: effect },
    async () => receipt()
  );
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.error?.code, "effect_budget_exhausted");
  assert.match(rejected.error?.message ?? "", /could not be persisted/);
  const record = [...store.records.values()].find(
    (entry) => entry.operationId === "op-release-b"
  )!;
  assert.equal(record.consumption.settled, false);
});

test("a retried budget-released operation reserves its line while in flight", async () => {
  const store = new MemoryStore();
  const subject = ledger(store, {
    effectLimits: [{ effectKey: "block:edit", amount: 1 }],
  });
  const effect = [{ effectKey: "block:edit" as const, amount: 1 }];
  await subject.invoke(
    { operationId: "op-retry-a", implementation: IDENTITY, inputs: {}, reservedEffects: effect },
    async () => receipt()
  );
  const rejected = await subject.invoke(
    { operationId: "op-retry-b", implementation: IDENTITY, inputs: {}, reservedEffects: effect },
    async () => receipt()
  );
  assert.equal(rejected.error?.code, "effect_budget_exhausted");

  await subject.settle({
    operationId: "op-retry-a",
    reserved: effect,
    consumed: [],
    outcome: "completed",
  });

  let release: (() => void) | null = null;
  const pending = subject.invoke(
    { operationId: "op-retry-b", implementation: IDENTITY, inputs: {}, reservedEffects: effect },
    () =>
      new Promise<MinecraftActionResult>((resolve) => {
        release = () => resolve(receipt());
      })
  );
  for (let attempt = 0; attempt < 20 && release === null; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(release !== null, "the retried operation must reach dispatch");

  const competing = await subject.invoke(
    { operationId: "op-retry-c", implementation: IDENTITY, inputs: {}, reservedEffects: effect },
    async () => receipt()
  );
  assert.equal(competing.error?.code, "effect_budget_exhausted");

  (release as () => void)();
  assert.equal((await pending).status, "completed");
});

test("a settle for a dispatched record with no result keeps the boundary unknown", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  await subject.invoke(
    {
      operationId: "op-dispatch-only",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
    },
    async () => {
      throw new Error("crash after dispatch");
    }
  );
  await subject.settle({
    operationId: "op-dispatch-only",
    reserved: [{ effectKey: "block:edit", amount: 1 }],
    consumed: [{ effectKey: "block:edit", amount: 1 }],
    outcome: "completed",
  });
  const record = store.records.values().next().value as MinecraftOperationRecord;
  assert.equal(record.consumption.settled, true);
  assert.equal(record.consumption.unknown, true);
  assert.deepEqual(record.consumption.consumed, []);
  assert.equal(record.consumption.settlementOutcome, "unknown");
  assert.equal(record.consumption.conflict, true);
});

test("a first settle cannot claim a different outcome than the persisted result", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  await subject.invoke(
    { operationId: "op-outcome", implementation: IDENTITY, inputs: {}, reservedEffects: [] },
    async () => receipt({ actionType: "look", status: "failed", stopReason: "sdk_error" })
  );
  await subject.settle({
    operationId: "op-outcome",
    reserved: [],
    consumed: [],
    outcome: "completed",
  });
  const record = store.records.values().next().value as MinecraftOperationRecord;
  assert.equal(record.consumption.settlementOutcome, "failed");
  assert.equal(record.consumption.conflict, true);
});

test("a settle for a missing record or failing store is a silent no-op", async () => {
  const store = new MemoryStore();
  const subject = ledger(store);
  await subject.settle({ operationId: "missing", reserved: [], consumed: [], outcome: "unknown" });
  await subject.invoke({ operationId: "op-settle-fail", ...INVOKE }, async () => receipt());
  store.faults.update = true;
  await subject.settle({
    operationId: "op-settle-fail",
    reserved: INVOKE.reservedEffects,
    consumed: [],
    outcome: "completed",
  });
});
