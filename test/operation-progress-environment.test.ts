/**
 * E5-GC1-C adapter environment fence.
 *
 * A progress report is a claim about the world the operation was admitted
 * into. Every report re-reads the composition's trusted world snapshot and is
 * accepted only when all identity fields still match; a connect/epoch/
 * dimension/owner change rejects the report without persisting an event,
 * notifying subscribers or touching the operation's result and effects.
 *
 * Seam: the production ledger is driven with the production file store; only
 * the trusted world reader is injected so each field can be moved
 * independently. The reads() assertions pin the "re-read on every report"
 * contract rather than an internal call shape.
 *
 * What this seam cannot catch: the fence is not atomic with the SDK's own
 * environment change (a change between the read and the CAS is observed by
 * the next report, not this one), and it proves the ledger's comparison, not
 * that a real Mineflayer reconnect or dimension switch produces a matching
 * MinecraftOperationWorld. No real Minecraft E4 claim is made here.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { BaseImplementationIdentity } from "@ludensagent/execution/contracts";

import type { MinecraftActionResult } from "../src/actions/types.ts";
import { createFileOperationStore } from "../src/operations/file-store.ts";
import {
  createMinecraftOperationLedger,
  type MinecraftOperationLedger,
} from "../src/operations/ledger.ts";
import type {
  MinecraftOperationProgressEvent,
  MinecraftOperationRecord,
  MinecraftOperationWorld,
} from "../src/operations/types.ts";

const IDENTITY: BaseImplementationIdentity = {
  registrationId: "reg.progress.environment",
  providerRegistrationRevision: "rev.progress.environment",
  bindingKey: "binding.progress.environment",
  implementationId: "impl.minecraft.progress.environment",
  implementationVersion: "1.0.0",
};

const BINDING = { portId: "port.progress.env", scopeId: "scope.progress.env" };
const NAMESPACE = "ns-progress-environment";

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
    actionId: "action-environment",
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
  readonly setWorld: (value: MinecraftOperationWorld | null) => void;
  readonly setReadFailure: (value: boolean) => void;
  readonly reads: () => number;
  readonly directory: string;
}

async function createHarness(): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), "b06-progress-env-"));
  const store = createFileOperationStore({ directory });
  let world: MinecraftOperationWorld | null = WORLD;
  let failRead = false;
  let reads = 0;
  let ticks = 10_000;
  const ledger = createMinecraftOperationLedger({
    store,
    namespace: NAMESPACE,
    binding: BINDING,
    readWorld: () => {
      reads += 1;
      if (failRead) throw new Error("the trusted world reader failed");
      return world;
    },
    now: () => (ticks += 1),
  });
  return {
    ledger,
    store,
    setWorld: (value) => {
      world = value;
    },
    setReadFailure: (value) => {
      failRead = value;
    },
    reads: () => reads,
    directory,
  };
}

async function recordOf(
  harness: Harness,
  operationId: string
): Promise<MinecraftOperationRecord> {
  const record = await harness.store.read(NAMESPACE, operationId);
  assert.ok(record, `missing record ${operationId}`);
  return record;
}

const FIELD_CASES: ReadonlyArray<{
  readonly name: string;
  readonly changed: Partial<MinecraftOperationWorld>;
}> = [
  { name: "world identity", changed: { worldIdentity: "world.other" } },
  { name: "world generation", changed: { worldGeneration: "gen-2" } },
  { name: "character", changed: { characterId: "Another" } },
  { name: "dimension", changed: { dimension: "nether" } },
  { name: "source epoch", changed: { sourceEpoch: 2 } },
  { name: "environment revision", changed: { environmentRevision: "env-2" } },
  { name: "owner", changed: { ownerId: "owner-2" } },
];

test("every environment field gates progress writes", async () => {
  const outcomes: Array<{
    name: string;
    rejected: boolean;
    persisted: number;
    notified: number;
    diagnostic: boolean;
  }> = [];

  const cases = [
    { name: "unchanged", changed: {} as Partial<MinecraftOperationWorld> },
    ...FIELD_CASES,
  ];
  for (const { name, changed } of cases) {
    const harness = await createHarness();
    try {
      const operationId = `op-env-${name.replaceAll(" ", "-")}`;
      const events: MinecraftOperationProgressEvent[] = [];
      harness.ledger.subscribeProgress(operationId, (event) => {
        events.push(event);
      });
      let reportError: unknown = null;
      const result = await harness.ledger.invoke(
        {
          operationId,
          implementation: IDENTITY,
          inputs: { target: "environment" },
          reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
        },
        async (snapshot) => {
          harness.setWorld({ ...WORLD, ...changed });
          try {
            await snapshot.reportProgress({
              stage: "stage-a",
              fraction: 0.5,
              summary: "stage A completed",
            });
          } catch (error) {
            reportError = error;
            // The implementation keeps running; only the progress claim is
            // refused.
          }
          return receipt();
        }
      );
      const record = await recordOf(harness, operationId);
      const rejected = reportError !== null;
      outcomes.push({
        name,
        rejected,
        persisted: record.progress?.events.length ?? 0,
        notified: events.length,
        diagnostic: record.diagnostics.some((entry) =>
          entry.includes("progress rejected because")
        ),
      });
      assert.equal(result.status, "completed", name);
      if (name === "unchanged") {
        assert.equal(rejected, false, name);
        assert.equal(record.progress?.lastSequence, 1, name);
        assert.equal(record.progress?.events[0]?.environmentRevision, WORLD.environmentRevision, name);
        assert.equal(events.length, 1, name);
        assert.equal(
          record.diagnostics.some((entry) => entry.includes("progress rejected")),
          false,
          name
        );
      } else {
        assert.equal(rejected, true, name);
        assert.match(
          String(reportError),
          /environment does not match the current environment/,
          name
        );
        assert.equal(record.progress, undefined, name);
        assert.equal(events.length, 0, name);
        assert.equal(
          record.diagnostics.some((entry) =>
            entry.includes("progress rejected because the operation environment changed")
          ),
          true,
          name
        );
      }
      // The rejected claim never changes the operation's outcome or effects.
      assert.equal(record.result?.status, "completed", name);
      assert.deepEqual(record.consumption.reserved, [
        { effectKey: "block:edit", amount: 1 },
      ], name);
      assert.deepEqual(record.consumption.consumed, [], name);
      assert.equal(record.consumption.settled, false, name);
    } finally {
      await rm(harness.directory, { recursive: true, force: true });
    }
  }

  assert.deepEqual(
    outcomes.map(({ name, rejected, persisted, notified, diagnostic }) => ({
      name,
      rejected,
      persisted,
      notified,
      diagnostic,
    })),
    [
      { name: "unchanged", rejected: false, persisted: 1, notified: 1, diagnostic: false },
      ...FIELD_CASES.map(({ name }) => ({
        name,
        rejected: true,
        persisted: 0,
        notified: 0,
        diagnostic: true,
      })),
    ]
  );

  const evidenceDirectory = process.env.LUDENS_EVIDENCE_DIR;
  if (evidenceDirectory !== undefined) {
    await mkdir(evidenceDirectory, { recursive: true });
    await writeFile(
      join(evidenceDirectory, "e5-gc1-adapter-epoch-fence.json"),
      JSON.stringify(
        {
          scenario: "E5-GC1-C adapter environment fence for progress",
          evidenceLevel:
            "adapter ledger with production file store and injected trusted world; not real Minecraft E4",
          commit: process.env.LUDENS_EVIDENCE_COMMIT ?? null,
          node: process.version,
          pid: process.pid,
          fields: [
            "worldIdentity",
            "worldGeneration",
            "characterId",
            "dimension",
            "sourceEpoch",
            "environmentRevision",
            "ownerId",
          ],
          cases: outcomes,
        },
        null,
        2
      ),
      "utf8"
    );
  }
});

test("an unverifiable environment rejects progress without an event", async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly makeUnverifiable: (harness: Harness) => void;
  }> = [
    { name: "reader returns null", makeUnverifiable: (harness) => harness.setWorld(null) },
    {
      name: "reader throws",
      makeUnverifiable: (harness) => harness.setReadFailure(true),
    },
  ];
  for (const { name, makeUnverifiable } of cases) {
    const harness = await createHarness();
    try {
      const operationId = `op-env-unverifiable-${name.replaceAll(" ", "-")}`;
      const events: MinecraftOperationProgressEvent[] = [];
      harness.ledger.subscribeProgress(operationId, (event) => {
        events.push(event);
      });
      let reportError: unknown = null;
      const result = await harness.ledger.invoke(
        {
          operationId,
          implementation: IDENTITY,
          inputs: { target: "environment" },
          reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
        },
        async (snapshot) => {
          makeUnverifiable(harness);
          try {
            await snapshot.reportProgress({ summary: "stage A completed" });
          } catch (error) {
            reportError = error;
          }
          return receipt();
        }
      );
      const record = await recordOf(harness, operationId);
      assert.equal(result.status, "completed", name);
      assert.equal(events.length, 0, name);
      assert.equal(record.progress, undefined, name);
      assert.match(
        String(reportError),
        /environment does not match the current environment/,
        name
      );
      assert.equal(
        record.diagnostics.some((entry) =>
          entry.includes(
            "progress rejected because the current environment is unverifiable"
          )
        ),
        true,
        name
      );
    } finally {
      await rm(harness.directory, { recursive: true, force: true });
    }
  }
});

test("a drift after accepted progress stops the sequence", async () => {
  const harness = await createHarness();
  try {
    const operationId = "op-env-drift-after-accept";
    const events: MinecraftOperationProgressEvent[] = [];
    harness.ledger.subscribeProgress(operationId, (event) => {
      events.push(event);
    });
    let secondError: unknown = null;
    await harness.ledger.invoke(
      {
        operationId,
        implementation: IDENTITY,
        inputs: { target: "environment" },
        reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
      },
      async (snapshot) => {
        await snapshot.reportProgress({
          stage: "stage-a",
          fraction: 0.25,
          summary: "stage A completed",
        });
        assert.equal(harness.reads(), 2, "invoke + report each read the world");
        harness.setWorld({ ...WORLD, sourceEpoch: 2 });
        try {
          await snapshot.reportProgress({
            stage: "stage-b",
            fraction: 0.75,
            summary: "stage B completed",
          });
        } catch (error) {
          secondError = error;
        }
        return receipt();
      }
    );
    const record = await recordOf(harness, operationId);
    assert.match(
      String(secondError),
      /environment does not match the current environment/
    );
    assert.equal(record.progress?.lastSequence, 1);
    assert.equal(record.progress?.events.length, 1);
    assert.deepEqual(
      events.map((event) => event.sequence),
      [1]
    );
    assert.equal(harness.reads(), 3, "each report re-reads the world");
  } finally {
    await rm(harness.directory, { recursive: true, force: true });
  }
});
