/**
 * B06 operation progress: real completed sub-steps, operation-scoped
 * subscription, durable bounded history and terminal fences.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  AdapterOperationProgress,
  BaseImplementationIdentity,
} from "@ludensagent/execution/contracts";

import type {
  MinecraftActionResult,
  MinecraftAdapter,
  MinecraftBaseActionImplementation,
} from "../src/index.ts";
import { createFileOperationStore } from "../src/operations/file-store.ts";
import {
  createMinecraftOperationLedger,
  type MinecraftOperationReportProgressInput,
} from "../src/operations/ledger.ts";
import type {
  MinecraftOperationProgressEvent,
  MinecraftOperationRecord,
  MinecraftOperationWorld,
} from "../src/operations/types.ts";
import {
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

const IDENTITY: BaseImplementationIdentity = {
  registrationId: "reg.progress",
  providerRegistrationRevision: "rev.progress",
  bindingKey: "binding.progress.test",
  implementationId: "impl.minecraft.progress",
  implementationVersion: "1.0.0",
};
const BINDING = { portId: "port.progress", scopeId: "scope.progress" };

interface Harness {
  readonly adapter: MinecraftAdapter;
  readonly directory: string;
  readonly port: ReturnType<MinecraftAdapter["getSkillAdapterPort"]>;
  readonly calls: string[];
  readonly reporters: Array<
    (input: {
      stage?: string;
      fraction?: number;
      summary: string;
    }) => Promise<MinecraftOperationProgressEvent>
  >;
}

async function createHarness(
  options: {
    readonly progressHistoryLimit?: number;
    readonly directory?: string;
  } = {},
): Promise<Harness> {
  const directory =
    options.directory ?? (await mkdtemp(join(tmpdir(), "b06-progress-")));
  const calls: string[] = [];
  const reporters: Harness["reporters"] = [];
  let ticks = 10_000;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(request): Promise<MinecraftActionResult> {
      calls.push(request.operationId);
      assert.ok(request.reportProgress);
      reporters.push(request.reportProgress);
      await request.reportProgress({
        stage: "stage-a",
        fraction: 0.25,
        summary: "stage A completed",
      });
      await request.reportProgress({
        stage: "stage-b",
        fraction: 0.75,
        summary: "stage B completed",
      });
      return harness.adapter.actions.look({ yaw: 0.25, pitch: 0.125 });
    },
  };
  let harness: Harness;
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport, {
    worldIdentity: "world.progress",
    worldGeneration: "gen-1",
    now: () => (ticks += 1),
    operationLedger: {
      directory,
      ...(options.progressHistoryLimit === undefined
        ? {}
        : { progressHistoryLimit: options.progressHistoryLimit }),
    },
    baseImplementations: [base],
  });
  await startActionAdapter(adapter, transport);
  harness = {
    adapter,
    directory,
    port: adapter.getSkillAdapterPort(BINDING),
    calls,
    reporters,
  };
  return harness;
}

async function records(directory: string): Promise<MinecraftOperationRecord[]> {
  const namespaces = (await readdir(directory)).filter((entry) =>
    entry.startsWith("ns-"),
  );
  assert.equal(namespaces.length, 1);
  const namespaceDirectory = join(directory, namespaces[0]!);
  const found: MinecraftOperationRecord[] = [];
  for (const entry of await readdir(namespaceDirectory)) {
    if (!entry.startsWith("op-")) continue;
    const versions = (await readdir(join(namespaceDirectory, entry)))
      .filter((file) => /^v\d+\.json$/.test(file))
      .sort(
        (left, right) =>
          Number(right.slice(1, -5)) - Number(left.slice(1, -5)),
      );
    assert.ok(versions[0] !== undefined);
    found.push(
      JSON.parse(
        await readFile(
          join(namespaceDirectory, entry, versions[0]!),
          "utf8",
        ),
      ) as MinecraftOperationRecord,
    );
  }
  return found;
}

/**
 * Synchronous read used from inside a progress listener: the listener must
 * only run after the ledger persisted the event, so the newest version file
 * must already contain it.
 */
function latestRecordSync(
  directory: string,
  operationId: string,
): MinecraftOperationRecord {
  for (const namespace of readdirSync(directory).filter((entry) =>
    entry.startsWith("ns-"),
  )) {
    const namespaceDirectory = join(directory, namespace);
    for (const entry of readdirSync(namespaceDirectory)) {
      if (!entry.startsWith("op-")) continue;
      const operationDirectory = join(namespaceDirectory, entry);
      const versions = readdirSync(operationDirectory)
        .filter((file) => /^v\d+\.json$/.test(file))
        .sort(
          (left, right) =>
            Number(right.slice(1, -5)) - Number(left.slice(1, -5)),
        );
      for (const version of versions) {
        const record = JSON.parse(
          readFileSync(join(operationDirectory, version), "utf8"),
        ) as MinecraftOperationRecord;
        if (record.operationId === operationId) return record;
      }
    }
  }
  throw new Error(`no operation record for ${operationId}`);
}

test("progress records real stages with stable identity before the result", async () => {
  const harness = await createHarness();
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    const seen: MinecraftOperationProgressEvent[] = [];
    const unsubscribe = harness.port.subscribeOperationProgress?.(
      "op-progress",
      (event) => seen.push(event as MinecraftOperationProgressEvent),
    );
    assert.ok(unsubscribe);
    const result = await implementation.invoke({
      operationId: "op-progress",
      implementation: IDENTITY,
      inputs: { yaw: 0.25, pitch: 0.125 },
      reservedEffects: [],
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(
      seen.map((event) => event.sequence),
      [1, 2],
    );
    assert.deepEqual(
      seen.map((event) => event.eventId),
      ["op-progress:1", "op-progress:2"],
    );
    assert.deepEqual(
      seen.map((event) => event.stage),
      ["stage-a", "stage-b"],
    );
    assert.ok(
      seen.every(
        (event) => event.environmentRevision.length > 0,
      ),
    );
    unsubscribe();
    unsubscribe();
    assert.equal(harness.calls.length, 1);

    const [record] = await records(harness.directory);
    assert.ok(record);
    assert.equal(record.progress?.lastSequence, 2);
    assert.equal(record.progress?.events.length, 2);
    assert.equal(record.progress?.truncated, false);
    assert.deepEqual(
      record.progress?.events.map((event) => event.environmentRevision),
      [record.world.environmentRevision, record.world.environmentRevision],
    );
    assert.equal(
      new Set(record.progress?.events.map((event) => event.eventId)).size,
      2,
    );
    // A terminal operation no longer offers an active progress stream.
    assert.throws(
      () =>
        harness.port.subscribeOperationProgress?.("op-progress", () => {}),
      /terminal/,
    );
    await assert.rejects(
      () =>
        harness.reporters[0]!({
          stage: "late",
          summary: "reported after terminal",
        }),
      /not accepting progress/,
    );
    const [afterLate] = await records(harness.directory);
    assert.equal(afterLate?.phase, "completed");
    assert.ok(
      afterLate?.diagnostics.some((line) => /late progress/i.test(line)),
    );
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("progress subscriptions are operation-scoped and listener errors are isolated", async () => {
  const harness = await createHarness();
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    const first: MinecraftOperationProgressEvent[] = [];
    const second: MinecraftOperationProgressEvent[] = [];
    const firstUnsub = harness.port.subscribeOperationProgress?.(
      "op-first",
      (event) => {
        first.push(event as MinecraftOperationProgressEvent);
        throw new Error("listener failed");
      },
    );
    const secondUnsub = harness.port.subscribeOperationProgress?.(
      "op-second",
      (event) => second.push(event as MinecraftOperationProgressEvent),
    );
    assert.ok(firstUnsub);
    assert.ok(secondUnsub);
    await implementation.invoke({
      operationId: "op-first",
      implementation: IDENTITY,
      inputs: { yaw: 0.1, pitch: 0.1 },
      reservedEffects: [],
    });
    await implementation.invoke({
      operationId: "op-second",
      implementation: IDENTITY,
      inputs: { yaw: 0.2, pitch: 0.2 },
      reservedEffects: [],
    });
    assert.equal(first.length, 2);
    assert.equal(second.length, 2);
    assert.ok(second.every((event) => event.eventId.startsWith("op-second:")));
    firstUnsub();
    secondUnsub();
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("progress history is bounded and truncation is explicit", async () => {
  const harness = await createHarness({ progressHistoryLimit: 2 });
  try {
    let reporter:
      | ((
          input: {
            stage?: string;
            fraction?: number;
            summary: string;
          },
        ) => Promise<MinecraftOperationProgressEvent>)
      | undefined;
    const base: MinecraftBaseActionImplementation = {
      identity: IDENTITY,
      async invoke(request) {
        reporter = request.reportProgress;
        for (let index = 1; index <= 4; index += 1) {
          await request.reportProgress!({
            stage: `s${index}`,
            summary: `step ${index}`,
          });
        }
        return harness.adapter.actions.look({ yaw: 0, pitch: 0 });
      },
    };
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport, {
      worldIdentity: "world.progress",
      worldGeneration: "gen-1",
      now: () => 20_000,
      operationLedger: { directory: harness.directory, progressHistoryLimit: 2 },
      baseImplementations: [base],
    });
    await startActionAdapter(adapter, transport);
    try {
      const port = adapter.getSkillAdapterPort(BINDING);
      const implementation = await port.getBaseImplementation(IDENTITY);
      assert.ok(implementation);
      await implementation.invoke({
        operationId: "op-bounded",
        implementation: IDENTITY,
        inputs: {},
        reservedEffects: [],
      });
      const record = (await records(harness.directory)).find(
        (item) => item.operationId === "op-bounded",
      );
      assert.equal(record?.progress?.lastSequence, 4);
      assert.equal(record?.progress?.events.length, 2);
      assert.deepEqual(
        record?.progress?.events.map((event) => event.sequence),
        [3, 4],
      );
      assert.equal(record?.progress?.truncated, true);
      assert.ok(reporter);
    } finally {
      await adapter.shutdown();
    }
  } finally {
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("every malformed progress history fails closed without losing the operation", async () => {
  const harness = await createHarness();
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    await implementation.invoke({
      operationId: "op-corrupt-progress",
      implementation: IDENTITY,
      inputs: { yaw: 0.3, pitch: 0.3 },
      reservedEffects: [],
    });
    const namespaces = (await readdir(harness.directory)).filter((entry) =>
      entry.startsWith("ns-"),
    );
    const namespaceDirectory = join(harness.directory, namespaces[0]!);
    const operationDirectory = join(
      namespaceDirectory,
      (await readdir(namespaceDirectory)).find((entry) =>
        entry.startsWith("op-"),
      )!,
    );
    const version = (await readdir(operationDirectory))
      .filter((file) => /^v\d+\.json$/.test(file))
      .sort(
        (left, right) =>
          Number(right.slice(1, -5)) - Number(left.slice(1, -5)),
      )[0]!;
    const path = join(operationDirectory, version);
    const pristine = JSON.parse(await readFile(path, "utf8")) as {
      progress: {
        lastSequence: number;
        truncated: boolean;
        events: Record<string, unknown>[];
      };
    } & Record<string, unknown>;

    const cases: [string, (raw: typeof pristine) => void][] = [
      [
        "lastSequence does not match the events",
        (raw) => {
          raw.progress.lastSequence = 9;
          raw.progress.events = [];
        },
      ],
      [
        "duplicate eventId",
        (raw) => {
          raw.progress.events[1]!.eventId = raw.progress.events[0]!.eventId;
        },
      ],
      [
        "backwards sequence",
        (raw) => {
          raw.progress.events[1]!.sequence = raw.progress.events[0]!.sequence;
        },
      ],
      [
        "missing summary",
        (raw) => {
          delete raw.progress.events[0]!.summary;
        },
      ],
      [
        "oversized summary",
        (raw) => {
          raw.progress.events[0]!.summary = "x".repeat(4_097);
        },
      ],
      [
        "empty environment revision",
        (raw) => {
          raw.progress.events[0]!.environmentRevision = "";
        },
      ],
      [
        "malformed stage",
        (raw) => {
          raw.progress.events[0]!.stage = 5;
        },
      ],
      [
        "non-finite occurredAt",
        (raw) => {
          raw.progress.events[0]!.occurredAt = "later";
        },
      ],
      [
        "fraction out of range",
        (raw) => {
          raw.progress.events[0]!.fraction = 1.5;
        },
      ],
      [
        "history is not an object",
        (raw) => {
          (raw as { progress: unknown }).progress = "bad";
        },
      ],
      [
        "history fields are invalid",
        (raw) => {
          (raw.progress as { truncated: unknown }).truncated = "yes";
        },
      ],
      [
        "events are not an array",
        (raw) => {
          (raw.progress as { events: unknown }).events = "bad";
        },
      ],
      [
        "an event is not an object",
        (raw) => {
          raw.progress.events[0] = null as unknown as Record<string, unknown>;
        },
      ],
      [
        "stage exceeds the accepted byte bound",
        (raw) => {
          raw.progress.events[0]!.stage = "s".repeat(257);
        },
      ],
    ];

    for (const [label, mutate] of cases) {
      const raw = structuredClone(pristine);
      mutate(raw);
      await writeFile(path, JSON.stringify(raw), "utf8");
      const lookup = await harness.port.getOperationStatus?.(
        "op-corrupt-progress",
      );
      assert.equal(lookup?.status, "unknown", label);
      assert.match(lookup?.reason ?? "", /progress|unreadable|invalid/i, label);
    }

    // Restoring the durable record proves the corruption was the only cause.
    await writeFile(path, JSON.stringify(pristine), "utf8");
    const restored = await harness.port.getOperationStatus?.(
      "op-corrupt-progress",
    );
    assert.equal(restored?.status, "known");
    assert.equal(
      restored?.status === "known" ? restored.result?.status : null,
      "completed",
    );
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("progress history survives a ledger reopen and does not re-invoke", async () => {
  const harness = await createHarness();
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    const request = {
      operationId: "op-reopen",
      implementation: IDENTITY,
      inputs: { yaw: 0.5, pitch: 0.5 },
      reservedEffects: [],
    };
    const first = await implementation.invoke(request);
    assert.equal(first.status, "completed");
    await harness.adapter.shutdown();

    const reopened = await createHarness({ directory: harness.directory });
    try {
      const reopenedImplementation =
        await reopened.port.getBaseImplementation(IDENTITY);
      assert.ok(reopenedImplementation);
      const second = await reopenedImplementation.invoke(request);
      assert.deepEqual(second, first);
      assert.equal(reopened.calls.length, 0);
      const record = (await records(harness.directory)).find(
        (item) => item.operationId === "op-reopen",
      );
      assert.equal(record?.progress?.events.length, 2);
      assert.deepEqual(
        record?.progress?.events.map((event) => event.sequence),
        [1, 2],
      );
    } finally {
      await reopened.adapter.shutdown();
    }
  } finally {
    await rm(harness.directory, { recursive: true, force: true });
  }
});

async function createCustomHarness(
  base: MinecraftBaseActionImplementation,
  options: {
    readonly directory?: string;
    readonly now?: () => number;
    readonly progressHistoryLimit?: number;
    readonly maxProgressSummaryBytes?: number;
    readonly effectLimits?: readonly { effectKey: string; amount: number }[];
  } = {},
): Promise<Harness> {
  const directory =
    options.directory ?? (await mkdtemp(join(tmpdir(), "b06-progress-")));
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport, {
    worldIdentity: "world.progress",
    worldGeneration: "gen-1",
    now: options.now ?? (() => 30_000),
    operationLedger: {
      directory,
      ...(options.progressHistoryLimit === undefined
        ? {}
        : { progressHistoryLimit: options.progressHistoryLimit }),
      ...(options.maxProgressSummaryBytes === undefined
        ? {}
        : { maxProgressSummaryBytes: options.maxProgressSummaryBytes }),
      ...(options.effectLimits === undefined
        ? {}
        : { effectLimits: options.effectLimits }),
    },
    baseImplementations: [base],
  });
  await startActionAdapter(adapter, transport);
  return {
    adapter,
    directory,
    port: adapter.getSkillAdapterPort(BINDING),
    calls: [],
    reporters: [],
  };
}

test("progress is durable before a subscriber observes it", async () => {
  let harness: Harness;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(request) {
      await request.reportProgress!({
        stage: "stage-a",
        summary: "first durable step",
      });
      return harness.adapter.actions.look({ yaw: 0, pitch: 0 });
    },
  };
  harness = await createCustomHarness(base);
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    const observed: MinecraftOperationRecord[] = [];
    const unsubscribe = harness.port.subscribeOperationProgress?.(
      "op-durable",
      () => observed.push(latestRecordSync(harness.directory, "op-durable")),
    );
    assert.ok(unsubscribe);
    await implementation.invoke({
      operationId: "op-durable",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
    unsubscribe();
    assert.equal(observed.length, 1);
    assert.deepEqual(
      observed[0]?.progress?.events.map((event) => event.sequence),
      [1],
    );
    assert.equal(observed[0]?.phase, "dispatching");
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("an important progress flag reaches the L4 projection", async () => {
  let harness: Harness;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(request) {
      await request.reportProgress!({
        important: true,
        stage: "near_end",
        fraction: 0.6,
        summary: "near the wall-time budget",
      });
      await request.reportProgress!({ important: false, summary: "ordinary step" });
      return harness.adapter.actions.look({ yaw: 0, pitch: 0 });
    },
  };
  harness = await createCustomHarness(base);
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    const observed: AdapterOperationProgress[] = [];
    const unsubscribe = harness.port.subscribeOperationProgress?.(
      "op-important",
      (event) => observed.push(event),
    );
    assert.ok(unsubscribe);
    await implementation.invoke({
      operationId: "op-important",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
    unsubscribe();
    assert.equal(observed.length, 2);
    assert.equal(observed[0]?.important, true);
    assert.equal(observed[0]?.stage, "near_end");
    assert.equal(observed[0]?.fraction, 0.6);
    assert.equal(observed[1]?.important, undefined);
    const record = (await records(harness.directory)).find(
      (item) => item.operationId === "op-important",
    );
    assert.equal(record?.progress?.events[0]?.important, true);
    assert.equal(record?.progress?.events[1]?.important, undefined);
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("the writer rejects a non-boolean important flag", async () => {
  let harness: Harness;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(request) {
      await assert.rejects(
        () =>
          request.reportProgress!({
            important: 1 as unknown as boolean,
            summary: "bad flag",
          }),
        /important must be a boolean/,
      );
      return harness.adapter.actions.look({ yaw: 0, pitch: 0 });
    },
  };
  harness = await createCustomHarness(base);
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    await implementation.invoke({
      operationId: "op-bad-important",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("a reporter is bound to its invocation and cannot record another operation", async () => {
  let harness: Harness;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(request) {
      await request.reportProgress!({ summary: "own step" });
      const forged = {
        summary: "forged step",
        operationId: "op-other",
      } as unknown as MinecraftOperationReportProgressInput;
      await request.reportProgress!(forged);
      return harness.adapter.actions.look({ yaw: 0, pitch: 0 });
    },
  };
  harness = await createCustomHarness(base);
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    const result = await implementation.invoke({
      operationId: "op-owner",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
    assert.equal(result.status, "completed");
    const all = await records(harness.directory);
    assert.deepEqual(
      all.map((record) => record.operationId),
      ["op-owner"],
    );
    assert.deepEqual(
      all[0]?.progress?.events.map((event) => event.eventId),
      ["op-owner:1", "op-owner:2"],
    );
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("progress never turns an unknown operation into a completed one", async () => {
  let harness: Harness;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(request) {
      await request.reportProgress!({ stage: "started", summary: "step" });
      throw new Error("SDK continuation was lost");
    },
  };
  harness = await createCustomHarness(base);
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    const result = await implementation.invoke({
      operationId: "op-unknown",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
    assert.equal(result.status, "unknown");
    const [record] = await records(harness.directory);
    assert.equal(record?.phase, "dispatching");
    assert.equal(record?.result, null);
    assert.equal(record?.progress?.lastSequence, 1);
    assert.ok(record?.diagnostics.some((line) => /threw/.test(line)));
    const lookup = await harness.port.getOperationStatus?.("op-unknown");
    assert.equal(lookup?.status, "unknown");
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("subscriptions reject malformed, terminal and environment-stale operations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b06-progress-unit-"));
  const store = createFileOperationStore({ directory });
  let world: MinecraftOperationWorld | null = {
    worldIdentity: "world.progress",
    worldGeneration: "gen-1",
    characterId: "steve",
    dimension: "overworld",
    sourceEpoch: 1,
    environmentRevision: "env:1",
    ownerId: "owner",
  };
  const ledger = createMinecraftOperationLedger({
    store,
    namespace: "ns-progress-unit",
    binding: BINDING,
    readWorld: () => world,
    now: () => 40_000,
    effectLimits: [{ effectKey: "block:edit", amount: 5 }],
  });
  try {
    const reserved = await ledger.reserve({
      operationId: "op-sub",
      implementation: IDENTITY,
      effects: [{ effectKey: "block:edit", amount: 1 }],
    });
    assert.equal(reserved.kind, "reserved");
    // Populate the synchronous operation view a real port obtains on lookup.
    await ledger.lookup("op-sub");

    const unsubscribe = ledger.subscribeProgress("op-sub", () => {});
    unsubscribe();
    unsubscribe();

    assert.throws(
      () => ledger.subscribeProgress("", () => {}),
      /non-empty/,
    );

    world = { ...world, environmentRevision: "env:changed" };
    assert.throws(
      () => ledger.subscribeProgress("op-sub", () => {}),
      /environment/,
    );

    world = null;
    assert.throws(
      () => ledger.subscribeProgress("op-sub", () => {}),
      /environment/,
    );

    world = {
      worldIdentity: "world.progress",
      worldGeneration: "gen-1",
      characterId: "steve",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: "env:1",
      ownerId: "owner",
    };
    assert.doesNotThrow(() =>
      ledger.subscribeProgress("op-pending", () => {})(),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("writer truncates stage and summary by UTF-8 bytes and stays readable", async () => {
  let harness: Harness;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(request) {
      await request.reportProgress!({
        stage: "s".repeat(300),
        summary: `😀${"x".repeat(600)}`,
      });
      return harness.adapter.actions.look({ yaw: 0, pitch: 0 });
    },
  };
  harness = await createCustomHarness(base, {
    maxProgressSummaryBytes: 256,
  });
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    await implementation.invoke({
      operationId: "op-writer-bounds",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
    const [record] = await records(harness.directory);
    const event = record?.progress?.events[0];
    assert.ok(event);
    assert.ok(Buffer.byteLength(event.summary, "utf8") <= 256);
    assert.ok(!event.summary.includes("�"));
    assert.ok(event.summary.endsWith("…"));
    assert.ok(Buffer.byteLength(event.stage ?? "", "utf8") <= 256);
    // The fail-closed reader accepts exactly what the writer persisted.
    const lookup = await harness.port.getOperationStatus?.("op-writer-bounds");
    assert.equal(lookup?.status, "known");
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("writer rejects an invalid stage type and a non-finite timestamp", async () => {
  let failStage = false;
  let failSummary = false;
  let failFraction = false;
  let failClock = false;
  let harness: Harness;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(request) {
      if (failSummary) {
        await assert.rejects(
          () => request.reportProgress!({ summary: "" }),
          /summary must be a non-empty string/,
        );
      }
      if (failStage) {
        await assert.rejects(
          () =>
            request.reportProgress!({
              stage: 5 as unknown as string,
              summary: "bad stage",
            }),
          /stage must be a non-empty string/,
        );
      }
      if (failFraction) {
        await assert.rejects(
          () => request.reportProgress!({ fraction: 1.5, summary: "bad" }),
          /fraction must be within/,
        );
      }
      if (failClock) {
        await assert.rejects(
          () => request.reportProgress!({ summary: "bad clock" }),
          /finite non-negative timestamp/,
        );
      }
      return harness.adapter.actions.look({ yaw: 0, pitch: 0 });
    },
  };
  harness = await createCustomHarness(base);
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    failSummary = true;
    await implementation.invoke({
      operationId: "op-bad-summary",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
    failSummary = false;
    failFraction = true;
    await implementation.invoke({
      operationId: "op-bad-fraction",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
    failFraction = false;
    failStage = true;
    await implementation.invoke({
      operationId: "op-bad-stage",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
    await harness.adapter.shutdown();
    failStage = false;
    failClock = true;
    harness = await createCustomHarness(base, { now: () => Number.NaN });
    const second = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(second);
    await second.invoke({
      operationId: "op-bad-clock",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("a reporter captured after a throw is rejected with a diagnostic", async () => {
  let harness: Harness;
  let captured:
    | ((input: { stage?: string; summary: string }) => Promise<unknown>)
    | undefined;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(request) {
      captured = request.reportProgress;
      await request.reportProgress!({ summary: "started" });
      throw new Error("SDK continuation lost");
    },
  };
  harness = await createCustomHarness(base);
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    const result = await implementation.invoke({
      operationId: "op-throw-late",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
    assert.equal(result.status, "unknown");
    assert.ok(captured);
    await assert.rejects(
      () => captured!({ summary: "late after throw" }),
      /not accepting progress/,
    );
    const [record] = await records(harness.directory);
    assert.ok(
      record?.diagnostics.some((line) => /invocation ended/.test(line)),
    );
    assert.equal(record?.progress?.events.length, 1);
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("a configured history limit above the reader cap is clamped and readable", async () => {
  let harness: Harness;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(request) {
      for (let sequence = 1; sequence <= 1_025; sequence += 1) {
        await request.reportProgress!({ summary: `s${sequence}` });
      }
      return harness.adapter.actions.look({ yaw: 0, pitch: 0 });
    },
  };
  harness = await createCustomHarness(base, { progressHistoryLimit: 5_000 });
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    const result = await implementation.invoke({
      operationId: "op-clampped",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
    assert.equal(result.status, "completed");
    const [record] = await records(harness.directory);
    assert.equal(record?.progress?.events.length, 1_024);
    assert.equal(record?.progress?.lastSequence, 1_025);
    assert.equal(record?.progress?.truncated, true);
    assert.equal(record?.progress?.events[0]?.sequence, 2);
    const lookup = await harness.port.getOperationStatus?.("op-clampped");
    assert.equal(lookup?.status, "known");
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("a retry after a budget rejection accepts progress again", async () => {
  let harness: Harness;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    declareEffects: () => [{ effectKey: "block:edit", amount: 1 }],
    async invoke(request) {
      await request.reportProgress!({ summary: `ran ${request.operationId}` });
      return harness.adapter.actions.look({ yaw: 0, pitch: 0 });
    },
  };
  const effects = [{ effectKey: "block:edit", amount: 1 }];
  harness = await createCustomHarness(base, {
    effectLimits: [{ effectKey: "block:edit", amount: 1 }],
  });
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    const first = await implementation.invoke({
      operationId: "op-budget-a",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: effects,
    });
    assert.equal(first.status, "completed");
    const rejected = await implementation.invoke({
      operationId: "op-budget-b",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: effects,
    });
    assert.notEqual(rejected.status, "completed");
    // Release A's reservation without consuming it, then retry B.
    await harness.port.settleEffect?.({
      operationId: "op-budget-a",
      reserved: effects,
      consumed: [],
      outcome: "completed",
    });
    const retried = await implementation.invoke({
      operationId: "op-budget-b",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: effects,
    });
    assert.equal(retried.status, "completed");
    const record = (await records(harness.directory)).find(
      (item) => item.operationId === "op-budget-b",
    );
    assert.equal(record?.progress?.events.length, 1);
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("a reporter from a previous invocation cannot write into a later one", async () => {
  let harness: Harness;
  const reporters = new Map<
    string,
    (input: { readonly summary: string }) => Promise<unknown>
  >();
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(request) {
      reporters.set(request.operationId, request.reportProgress!);
      if (request.operationId === "op-later") {
        const first = reporters.get("op-earlier");
        assert.ok(first);
        await assert.rejects(
          () => first!({ summary: "forged into a later invocation" }),
          /not accepting progress/,
        );
      }
      await request.reportProgress!({ summary: `ran ${request.operationId}` });
      return harness.adapter.actions.look({ yaw: 0, pitch: 0 });
    },
  };
  harness = await createCustomHarness(base);
  try {
    const implementation = await harness.port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    await implementation.invoke({
      operationId: "op-earlier",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
    await implementation.invoke({
      operationId: "op-later",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    });
    const all = await records(harness.directory);
    const later = all.find((item) => item.operationId === "op-later");
    assert.equal(later?.progress?.events.length, 1);
    const earlier = all.find((item) => item.operationId === "op-earlier");
    assert.ok(
      earlier?.diagnostics.some((line) => /invocation ended/.test(line)),
    );
  } finally {
    await harness.adapter.shutdown();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test("a same-process disconnect fences the pre-disconnect reporter", async () => {
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));
  const directory = await mkdtemp(join(tmpdir(), "b06-progress-reconnect-"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  let rejection: unknown = null;
  const transport = createActionTransport();
  let adapter: MinecraftAdapter;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(request) {
      started();
      await gate;
      try {
        await request.reportProgress?.({ summary: "after disconnect" });
      } catch (error) {
        rejection = error;
      }
      return adapter.actions.look({ yaw: 0.25, pitch: 0.125 });
    },
  };
  adapter = createActionAdapter(transport, {
    worldIdentity: "world.reconnect",
    worldGeneration: "gen-1",
    now: (() => {
      let ticks = 20_000;
      return () => (ticks += 1);
    })(),
    operationLedger: { directory },
    baseImplementations: [base],
  });
  try {
    const bot = await startActionAdapter(adapter, transport);
    const port = adapter.getSkillAdapterPort(BINDING);
    const implementation = await port.getBaseImplementation(IDENTITY);
    assert.ok(implementation);
    const before = await port.getEnvironment();
    const running = implementation.invoke({
      operationId: "op-reconnect",
      implementation: IDENTITY,
      inputs: { target: "reconnect" },
      reservedEffects: [],
    });
    await startedPromise;
    bot.end("simulated disconnect");
    await sleep(20);
    // The owner treats a lost connection as terminal: it must not silently
    // reconnect under the same owner and resume an old invocation.
    assert.equal(transport.bots.length, 1, "no silent reconnect");
    release();
    const result = await running;
    assert.equal(result.status, "rejected");
    assert.match(
      String(rejection),
      /environment does not match the current environment/,
    );
    await assert.rejects(adapter.initialize(), /closed|ended/);
  } finally {
    release();
    await adapter.shutdown();
    await rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});
