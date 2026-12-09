/**
 * E5-GC2-A adapter progress replay.
 *
 * One operation's persisted progress is read in bounded, ascending pages
 * through the production port. Replay is a pure read: it never dispatches,
 * mutates phase/result/effects, or invents events for a retention gap. A
 * cursor is opaque and bound to the exact operation.
 *
 * Seam: production ledger + production file store + the production
 * MinecraftOperationPort; only the trusted world reader and the Base
 * implementation are controlled. It cannot prove that a real reconnect
 * produces the same persisted history (no E4 claim).
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  AdapterOperationProgressReplay,
  AdapterOperationProgressReplayRequest,
  BaseImplementationIdentity,
} from "@ludensagent/execution/contracts";

import type { MinecraftActionResult } from "../src/actions/types.ts";
import { createFileOperationStore } from "../src/operations/file-store.ts";
import {
  createMinecraftOperationLedger,
  type MinecraftOperationLedger,
} from "../src/operations/ledger.ts";
import { createMinecraftOperationPort } from "../src/operations/port.ts";
import type {
  MinecraftOperationRecord,
  MinecraftOperationWorld,
} from "../src/operations/types.ts";

const IDENTITY: BaseImplementationIdentity = {
  registrationId: "reg.progress.replay",
  providerRegistrationRevision: "rev.progress.replay",
  bindingKey: "binding.progress.replay",
  implementationId: "impl.minecraft.progress.replay",
  implementationVersion: "1.0.0",
};

const BINDING = { portId: "port.progress.replay", scopeId: "scope.progress.replay" };
const NAMESPACE = "ns-progress-replay";

const WORLD: MinecraftOperationWorld = {
  worldIdentity: "world.progress",
  worldGeneration: "gen-1",
  characterId: "Ludens",
  dimension: "overworld",
  sourceEpoch: 1,
  environmentRevision: "minecraft-env:1:ready:overworld:world.progress",
  ownerId: "owner-1",
};

function receipt(overrides: Partial<MinecraftActionResult> = {}): MinecraftActionResult {
  return {
    actionId: "action-replay",
    actionType: "look",
    status: "completed",
    acceptedAt: 1,
    startedAt: 2,
    returnedAt: 3,
    sourceEpoch: 1,
    environmentRevision: WORLD.environmentRevision,
    worldIdentity: WORLD.worldIdentity,
    worldGeneration: WORLD.worldGeneration,
    ownerId: WORLD.ownerId,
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

interface Harness {
  readonly ledger: MinecraftOperationLedger;
  readonly store: ReturnType<typeof createFileOperationStore>;
  readonly read: (
    request: AdapterOperationProgressReplayRequest,
    signal?: AbortSignal
  ) => Promise<AdapterOperationProgressReplay>;
  readonly setWorld: (value: MinecraftOperationWorld) => void;
  readonly directory: string;
}

async function createHarness(options: {
  readonly progressHistoryLimit?: number;
  readonly legacyNamespaces?: readonly string[];
} = {}): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), "b06-progress-replay-"));
  const store = createFileOperationStore({ directory });
  let world: MinecraftOperationWorld = WORLD;
  let ticks = 10_000;
  const ledger = createMinecraftOperationLedger({
    store,
    namespace: NAMESPACE,
    binding: BINDING,
    readWorld: () => world,
    now: () => (ticks += 1),
    ...(options.progressHistoryLimit === undefined
      ? {}
      : { progressHistoryLimit: options.progressHistoryLimit }),
    ...(options.legacyNamespaces === undefined
      ? {}
      : { legacyNamespaces: options.legacyNamespaces }),
  });
  const port = createMinecraftOperationPort({
    binding: BINDING,
    ledger,
    implementations: [],
    getEnvironment: async () => ({
      adapterId: "adapter.replay",
      gameVersion: { scheme: "semver", value: "1.20.1" },
      environmentRevision: WORLD.environmentRevision,
    }),
    now: () => (ticks += 1),
  });
  assert.ok(port.readOperationProgress);
  return {
    ledger,
    store,
    read: (request, signal) => port.readOperationProgress!(request, signal),
    setWorld: (value) => {
      world = value;
    },
    directory,
  };
}

async function invokeWithProgress(
  harness: Harness,
  operationId: string,
  count: number
): Promise<void> {
  const result = await harness.ledger.invoke(
    {
      operationId,
      implementation: IDENTITY,
      inputs: { target: "replay" },
      reservedEffects: [],
    },
    async (snapshot) => {
      for (let index = 1; index <= count; index += 1) {
        await snapshot.reportProgress({
          stage: `stage-${index}`,
          fraction: index / count,
          summary: `stage ${index} completed`,
        });
      }
      return receipt();
    }
  );
  assert.equal(result.status, "completed");
}

async function recordOf(
  harness: Harness,
  operationId: string
): Promise<MinecraftOperationRecord> {
  const record = await harness.store.read(NAMESPACE, operationId);
  assert.ok(record);
  return record;
}

test("bounded pages follow nextCursor without inventing events", async () => {
  const harness = await createHarness();
  try {
    const operationId = "op-replay-pages";
    await invokeWithProgress(harness, operationId, 5);
    const first = await harness.read({ operationId, limit: 2 });
    assert.equal(first.kind, "page");
    assert.ok(first.kind === "page");
    assert.deepEqual(
      first.page.events.map((event) => event.sequence),
      [1, 2]
    );
    assert.equal(first.page.latestSequence, 5);
    assert.equal(first.page.firstRetainedSequence, 1);
    assert.equal(first.page.environmentRevision, WORLD.environmentRevision);
    assert.equal(first.page.retentionGap, false, "history is not lost");
    assert.equal(first.page.hasMore, true);
    assert.equal(typeof first.page.nextCursor, "string");

    const second = await harness.read({
      operationId,
      cursor: first.page.nextCursor!,
      limit: 2,
    });
    assert.ok(second.kind === "page");
    assert.deepEqual(
      second.page.events.map((event) => event.sequence),
      [3, 4]
    );
    assert.equal(second.page.retentionGap, false);
    assert.equal(second.page.hasMore, true);

    const third = await harness.read({
      operationId,
      cursor: second.page.nextCursor!,
      limit: 2,
    });
    assert.ok(third.kind === "page");
    assert.deepEqual(
      third.page.events.map((event) => event.sequence),
      [5]
    );
    assert.equal(third.page.retentionGap, false);
    assert.equal(third.page.hasMore, false);
    assert.equal(third.page.nextCursor, null);

    // An oversized limit is bounded by the adapter, not rejected.
    const clamped = await harness.read({
      operationId,
      afterSequence: 0,
      limit: 1_000,
    });
    assert.ok(clamped.kind === "page");
    assert.deepEqual(
      clamped.page.events.map((event) => event.sequence),
      [1, 2, 3, 4, 5]
    );
    assert.equal(clamped.page.retentionGap, false);
    assert.equal(clamped.page.hasMore, false);
    assert.equal(clamped.page.nextCursor, null);

    const evidenceDirectory = process.env.LUDENS_EVIDENCE_DIR;
    if (evidenceDirectory !== undefined) {
      await mkdir(evidenceDirectory, { recursive: true });
      await writeFile(
        join(evidenceDirectory, "e5-gc2-adapter-replay.json"),
        JSON.stringify(
          {
            scenario: "E5-GC2-A bounded adapter progress replay",
            evidenceLevel:
              "adapter ledger + production file store + production port; not real Minecraft E4",
            commit: process.env.LUDENS_EVIDENCE_COMMIT ?? null,
            node: process.version,
            pid: process.pid,
            operationId,
            latestSequence: first.page.latestSequence,
            firstRetainedSequence: first.page.firstRetainedSequence,
            environmentRevision: first.page.environmentRevision,
            pages: [
              {
                limit: 2,
                sequences: first.page.events.map((event) => event.sequence),
                retentionGap: first.page.retentionGap,
                hasMore: first.page.hasMore,
                nextCursor: first.page.nextCursor !== null,
              },
              {
                cursor: "first.nextCursor",
                sequences: second.page.events.map((event) => event.sequence),
                retentionGap: second.page.retentionGap,
                hasMore: second.page.hasMore,
                nextCursor: second.page.nextCursor !== null,
              },
              {
                cursor: "second.nextCursor",
                sequences: third.page.events.map((event) => event.sequence),
                retentionGap: third.page.retentionGap,
                hasMore: third.page.hasMore,
                nextCursor: third.page.nextCursor !== null,
              },
            ],
          },
          null,
          2
        ),
        "utf8"
      );
    }
  } finally {
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("afterSequence and retention gaps are reported exactly", async () => {
  const harness = await createHarness({ progressHistoryLimit: 2 });
  try {
    const operationId = "op-replay-retention";
    await invokeWithProgress(harness, operationId, 4);
    const fromStart = await harness.read({
      operationId,
      afterSequence: 0,
      limit: 10,
    });
    assert.ok(fromStart.kind === "page");
    assert.deepEqual(
      fromStart.page.events.map((event) => event.sequence),
      [3, 4]
    );
    assert.equal(fromStart.page.firstRetainedSequence, 3);
    assert.equal(fromStart.page.latestSequence, 4);
    assert.equal(
      fromStart.page.retentionGap,
      true,
      "retention gap is explicit"
    );
    assert.equal(fromStart.page.hasMore, false);
    assert.equal(fromStart.page.nextCursor, null);

    const afterLatest = await harness.read({
      operationId,
      afterSequence: 4,
    });
    assert.ok(afterLatest.kind === "page");
    assert.deepEqual(afterLatest.page.events, []);
    assert.equal(afterLatest.page.retentionGap, false);
    assert.equal(afterLatest.page.hasMore, false);
    assert.equal(afterLatest.page.nextCursor, null);
  } finally {
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("cursor and request failures are explicit", async () => {
  const harness = await createHarness();
  try {
    await invokeWithProgress(harness, "op-replay-source", 3);
    await invokeWithProgress(harness, "op-replay-other", 1);
    const sourcePage = await harness.read({
      operationId: "op-replay-source",
      limit: 1,
    });
    assert.ok(sourcePage.kind === "page");
    assert.ok(sourcePage.page.nextCursor);
    const sourceCursor = sourcePage.page.nextCursor;

    // A record written by another binding in the same namespace is not
    // disclosed as replayable, even though its stored id matches.
    const foreignLedger = createMinecraftOperationLedger({
      store: harness.store,
      namespace: NAMESPACE,
      binding: { portId: "other-port", scopeId: "other-scope" },
      readWorld: () => WORLD,
      now: () => 20_000,
    });
    await foreignLedger.invoke(
      {
        operationId: "op-replay-foreign-binding",
        implementation: IDENTITY,
        inputs: { target: "replay" },
        reservedEffects: [],
      },
      async () => receipt()
    );

    const nonObjectCursor = Buffer.from("1", "utf8").toString("base64url");
    const badVersionCursor = Buffer.from(
      JSON.stringify({ v: 2, operationId: "op-replay-source", afterSequence: 1 }),
      "utf8"
    ).toString("base64url");

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly request: AdapterOperationProgressReplayRequest;
      readonly kind: AdapterOperationProgressReplay["kind"];
      readonly reason?: RegExp;
    }> = [
      {
        name: "cursor for another operation",
        request: { operationId: "op-replay-other", cursor: sourceCursor },
        kind: "invalid_cursor",
        reason: /another operation/,
      },
      {
        name: "malformed cursor",
        request: { operationId: "op-replay-source", cursor: "not-a-cursor" },
        kind: "invalid_cursor",
        reason: /malformed/,
      },
      {
        name: "empty cursor",
        request: { operationId: "op-replay-source", cursor: "" },
        kind: "invalid_cursor",
        reason: /malformed/,
      },
      {
        name: "non-object cursor payload",
        request: { operationId: "op-replay-source", cursor: nonObjectCursor },
        kind: "invalid_cursor",
        reason: /malformed/,
      },
      {
        name: "unsupported cursor version",
        request: { operationId: "op-replay-source", cursor: badVersionCursor },
        kind: "invalid_cursor",
        reason: /unsupported version/,
      },
      {
        name: "cursor with an invalid field",
        request: {
          operationId: "op-replay-source",
          cursor: Buffer.from(
            JSON.stringify({
              v: 1,
              operationId: "",
              afterSequence: 1,
            }),
            "utf8"
          ).toString("base64url"),
        },
        kind: "invalid_cursor",
        reason: /malformed/,
      },
      {
        name: "cursor and afterSequence together",
        request: {
          operationId: "op-replay-source",
          cursor: sourceCursor,
          afterSequence: 0,
        },
        kind: "invalid_request",
        reason: /either afterSequence or cursor/,
      },
      {
        name: "negative afterSequence",
        request: { operationId: "op-replay-source", afterSequence: -1 },
        kind: "invalid_request",
        reason: /non-negative integer/,
      },
      {
        name: "zero limit",
        request: { operationId: "op-replay-source", limit: 0 },
        kind: "invalid_request",
        reason: /positive integer/,
      },
      {
        name: "empty operation id",
        request: { operationId: "" },
        kind: "invalid_request",
        reason: /non-empty string/,
      },
      {
        name: "oversized cursor",
        request: {
          operationId: "op-replay-source",
          cursor: "a".repeat(513),
        },
        kind: "invalid_cursor",
        reason: /too long/,
      },
      {
        name: "cursor at the size boundary is not too long",
        request: {
          operationId: "op-replay-source",
          cursor: "a".repeat(512),
        },
        kind: "invalid_cursor",
        reason: /malformed/,
      },
      {
        name: "operation id at the byte boundary",
        request: { operationId: "x".repeat(256) },
        kind: "unknown_operation",
      },
      {
        name: "multibyte operation id at the byte boundary",
        request: { operationId: "界".repeat(85) },
        kind: "unknown_operation",
      },
      {
        name: "multibyte operation id over the byte boundary",
        request: { operationId: "界".repeat(86) },
        kind: "invalid_request",
        reason: /too long/,
      },
      {
        name: "cursor with an oversized operation id",
        request: {
          operationId: "op-replay-source",
          cursor: Buffer.from(
            JSON.stringify({
              v: 1,
              operationId: "x".repeat(257),
              afterSequence: 1,
            }),
            "utf8"
          ).toString("base64url"),
        },
        kind: "invalid_cursor",
        reason: /malformed/,
      },
      {
        name: "oversized operation id",
        request: { operationId: "x".repeat(257) },
        kind: "invalid_request",
        reason: /too long/,
      },
      {
        name: "unknown operation",
        request: { operationId: "missing-operation" },
        kind: "unknown_operation",
      },
      {
        name: "foreign binding record",
        request: { operationId: "op-replay-foreign-binding" },
        kind: "unavailable",
        reason: /not available to this binding/,
      },
    ];
    for (const { name, request, kind, reason } of cases) {
      const result = await harness.read(request);
      assert.equal(result.kind, kind, name);
      if (reason !== undefined) {
        assert.match(
          result.kind === "page" ? "" : result.reason,
          reason,
          name
        );
      }
    }

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      harness.read({ operationId: "op-replay-source" }, controller.signal),
      (error: unknown) =>
        error instanceof Error && error.name === "AbortError",
      "an aborted replay must not read"
    );
  } finally {
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("replay is read-only and keeps the admission environment", async () => {
  const harness = await createHarness();
  try {
    const operationId = "op-replay-read-only";
    await invokeWithProgress(harness, operationId, 2);
    const before = await recordOf(harness, operationId);
    harness.setWorld({ ...WORLD, sourceEpoch: 2, environmentRevision: "env-2" });
    const page = await harness.read({ operationId, limit: 10 });
    assert.ok(page.kind === "page");
    assert.deepEqual(
      page.page.events.map((event) => event.sequence),
      [1, 2]
    );
    assert.equal(
      page.page.environmentRevision,
      WORLD.environmentRevision,
      "replay reports the admission snapshot, not the current environment"
    );
    const after = await recordOf(harness, operationId);
    assert.deepEqual(after, before, "replay must not mutate the record");
    assert.equal(after.phase, "completed");
    assert.equal(after.result?.status, "completed");
    assert.equal(after.diagnostics.length, before.diagnostics.length);
  } finally {
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("an operation without progress returns an empty page", async () => {
  const harness = await createHarness();
  try {
    const operationId = "op-replay-empty";
    await harness.ledger.invoke(
      {
        operationId,
        implementation: IDENTITY,
        inputs: { target: "replay" },
        reservedEffects: [],
      },
      async () => receipt()
    );
    const page = await harness.read({ operationId });
    assert.ok(page.kind === "page");
    assert.deepEqual(page.page.events, []);
    assert.equal(page.page.latestSequence, 0);
    assert.equal(page.page.firstRetainedSequence, null);
    assert.equal(page.page.retentionGap, false);
    assert.equal(page.page.hasMore, false);
    assert.equal(page.page.nextCursor, null);
  } finally {
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("a legacy-namespace record is replayed without migration", async () => {
  const legacyNamespace = "ns-progress-replay-legacy";
  const harness = await createHarness({ legacyNamespaces: [legacyNamespace] });
  try {
    const operationId = "op-replay-legacy";
    let ticks = 30_000;
    const legacyLedger = createMinecraftOperationLedger({
      store: harness.store,
      namespace: legacyNamespace,
      binding: BINDING,
      readWorld: () => WORLD,
      now: () => (ticks += 1),
    });
    await legacyLedger.invoke(
      {
        operationId,
        implementation: IDENTITY,
        inputs: { target: "replay" },
        reservedEffects: [],
      },
      async (snapshot) => {
        await snapshot.reportProgress({ summary: "stage 1 completed" });
        await snapshot.reportProgress({ summary: "stage 2 completed" });
        return receipt();
      }
    );
    const page = await harness.read({ operationId });
    assert.ok(page.kind === "page");
    assert.deepEqual(
      page.page.events.map((event) => event.sequence),
      [1, 2]
    );
    assert.equal(page.page.latestSequence, 2);
    // Read-only replay does not migrate the legacy record into the current
    // namespace.
    assert.equal(await harness.store.read(NAMESPACE, operationId), null);
  } finally {
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("a store read failure is unavailable, not absent", async () => {
  const harness = await createHarness();
  try {
    await invokeWithProgress(harness, "op-replay-read-failure", 1);
    const failingStore = {
      ...harness.store,
      read: async () => {
        throw new Error("disk unavailable");
      },
    };
    const failingLedger = createMinecraftOperationLedger({
      store: failingStore,
      namespace: NAMESPACE,
      binding: BINDING,
      readWorld: () => WORLD,
      now: () => 40_000,
    });
    const result = await failingLedger.readProgress({
      operationId: "op-replay-read-failure",
    });
    assert.equal(result.kind, "unavailable");
    assert.match(
      result.kind === "unavailable" ? result.reason : "",
      /could not be read: disk unavailable/
    );
  } finally {
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("a cursor for a maximum-length operation id stays within bounds", async () => {
  const harness = await createHarness();
  try {
    // 253 ASCII bytes + one 3-byte code point = exactly 256 UTF-8 bytes.
    const operationId = `${"x".repeat(253)}界`;
    await invokeWithProgress(harness, operationId, 3);
    const first = await harness.read({ operationId, limit: 1 });
    assert.ok(first.kind === "page");
    assert.ok(first.page.nextCursor);
    assert.ok(
      Buffer.byteLength(first.page.nextCursor, "utf8") <= 512,
      "the cursor produced for a valid id must be accepted by the bound"
    );
    const second = await harness.read({
      operationId,
      cursor: first.page.nextCursor,
      limit: 1,
    });
    assert.ok(second.kind === "page");
    assert.deepEqual(
      second.page.events.map((event) => event.sequence),
      [2]
    );
  } finally {
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("operation ids are bounded before any ledger path", async () => {
  const harness = await createHarness();
  try {
    // Empty ids are rejected by every entry path before any work.
    const emptyInvoke = await harness.ledger.invoke(
      {
        operationId: "",
        implementation: IDENTITY,
        inputs: { target: "replay" },
        reservedEffects: [],
      },
      async () => receipt()
    );
    assert.equal(emptyInvoke.error?.code, "invalid_operation_id");
    const emptyReserve = await harness.ledger.reserve({
      operationId: "",
      implementation: IDENTITY,
      effects: [],
    });
    assert.equal(emptyReserve.kind, "rejected");
    const emptyLookup = await harness.ledger.lookup("");
    assert.equal(emptyLookup.reason, "invalid_operation_id");
    assert.throws(
      () => harness.ledger.subscribeProgress("", () => {}),
      /non-empty/
    );

    const longId = "x".repeat(257);
    const invoked = await harness.ledger.invoke(
      {
        operationId: longId,
        implementation: IDENTITY,
        inputs: { target: "replay" },
        reservedEffects: [],
      },
      async () => receipt()
    );
    assert.equal(invoked.error?.code, "invalid_operation_id");
    const reserved = await harness.ledger.reserve({
      operationId: longId,
      implementation: IDENTITY,
      effects: [],
    });
    assert.equal(reserved.kind, "rejected");
    const looked = await harness.ledger.lookup(longId);
    assert.equal(looked.reason, "invalid_operation_id");
    assert.throws(
      () => harness.ledger.subscribeProgress(longId, () => {}),
      /too long/
    );
    const replayed = await harness.read({ operationId: longId });
    assert.equal(replayed.kind, "invalid_request");

    // JSON escaping can expand a legal raw id beyond the cursor bound; such an
    // id must be rejected at admission so replay can never emit an
    // unredeemable nextCursor.
    const escapedId = '"'.repeat(256);
    assert.equal(
      Buffer.byteLength(escapedId, "utf8"),
      256,
      "the raw id is within the raw byte bound"
    );
    const escapedInvoke = await harness.ledger.invoke(
      {
        operationId: escapedId,
        implementation: IDENTITY,
        inputs: { target: "replay" },
        reservedEffects: [],
      },
      async () => receipt()
    );
    assert.equal(escapedInvoke.error?.code, "invalid_operation_id");
    const escapedRead = await harness.read({ operationId: escapedId });
    assert.equal(escapedRead.kind, "invalid_request");
    assert.match(
      escapedRead.kind === "invalid_request" ? escapedRead.reason : "",
      /too long/
    );
  } finally {
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("a new adapter owner can replay historical progress", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b06-replay-owner-"));
  try {
    const store = createFileOperationStore({ directory });
    let ticks = 10_000;
    const ownerOne = createMinecraftOperationLedger({
      store,
      namespace: NAMESPACE,
      binding: BINDING,
      readWorld: () => WORLD,
      now: () => (ticks += 1),
    });
    const operationId = "op-replay-new-owner";
    await ownerOne.invoke(
      {
        operationId,
        implementation: IDENTITY,
        inputs: { target: "replay" },
        reservedEffects: [],
      },
      async (snapshot) => {
        await snapshot.reportProgress({ summary: "step 1" });
        await snapshot.reportProgress({ summary: "step 2" });
        return receipt();
      },
    );
    const ownerTwo = createMinecraftOperationLedger({
      store,
      namespace: NAMESPACE,
      binding: BINDING,
      readWorld: () => ({
        ...WORLD,
        sourceEpoch: 2,
        environmentRevision: "env-2",
        ownerId: "owner-2",
      }),
      now: () => (ticks += 1),
    });
    const page = await ownerTwo.readProgress({ operationId });
    assert.ok(page.kind === "page");
    assert.deepEqual(
      page.page.events.map((event) => event.sequence),
      [1, 2],
    );
    assert.equal(
      page.page.environmentRevision,
      WORLD.environmentRevision,
      "replay reports the admission environment, not the new owner's",
    );
    assert.deepEqual(
      page.page.events.map((event) => event.environmentRevision),
      [WORLD.environmentRevision, WORLD.environmentRevision],
    );
    const record = await store.read(NAMESPACE, operationId);
    assert.equal(record?.progress?.events.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
