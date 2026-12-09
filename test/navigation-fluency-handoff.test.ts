/**
 * Focused seam tests for thinking-while-moving fluency:
 * - B06 operation port bounded single-slot sequential handoff after `near_end`
 * - B09 progress-based `near_end` milestone emission on `travelTo` and `exploreToward`
 * - B09 3D `reach-block` search target for elevated blocks
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  AdapterEnvironmentSnapshot,
  BaseImplementationIdentity,
} from "@ludensagent/execution/contracts";

import {
  createMinecraftOperationPort,
  type MinecraftBaseActionImplementation,
} from "../src/operations/port.ts";
import { createMinecraftOperationLedger } from "../src/operations/ledger.ts";
import { createFileOperationStore } from "../src/operations/file-store.ts";
import type { MinecraftActionResult } from "../src/actions/types.ts";
import { createMinecraftNavigation } from "../src/navigation/coordinator.ts";
import type { MinecraftNavigationProgressUpdate } from "../src/navigation/types.ts";
import {
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
} from "./fixtures/navigation-fixtures.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";

const BINDING = { portId: "port.handoff", scopeId: "scope.handoff" };
const WORLD = { worldIdentity: "world.handoff", worldGeneration: "gen-1" };
const ENV: AdapterEnvironmentSnapshot = {
  adapterId: "minecraft-mineflayer",
  gameVersion: { scheme: "semver", value: "1.20.1" },
  environmentRevision: "rev-1",
};

function makeIdentity(id: string): BaseImplementationIdentity {
  return {
    registrationId: `reg.${id}`,
    providerRegistrationRevision: "rev-1",
    bindingKey: `binding.${id}`,
    implementationId: `impl.${id}`,
    implementationVersion: "1.0.0",
  };
}

function makeReceipt(
  operationId: string,
  status: MinecraftActionResult["status"]
): MinecraftActionResult {
  return Object.freeze({
    actionId: operationId,
    actionType: "capability",
    status,
    acceptedAt: 1_000,
    startedAt: 1_000,
    returnedAt: 1_010,
    sourceEpoch: 1,
    environmentRevision: "rev-1",
    worldIdentity: WORLD.worldIdentity,
    worldGeneration: WORLD.worldGeneration,
    ownerId: "owner-1",
    dimension: "overworld",
    target: null,
    inputs: {},
    sdkOutcome: "returned",
    observedOutcome: status === "completed" ? "confirmed" : "not_observed",
    stopReason: status === "completed" ? null : "failed",
    expectedEffects: [],
    observedEffects: [],
    effectsKnown: true,
    attribution: "not_observed",
    beforeCaptureId: null,
    afterCaptureId: null,
    sourceEventIds: [],
    eventSequences: [],
    evidenceRefs: [],
    resourceChanges: [],
    controlState: null,
    diagnostics: [],
    summary: `op ${status}`,
  });
}

test("operation port bounded sequential handoff covers completion, failure, timeout, abort, and non-near-end concurrency", async (t) => {
  const cases = [
    {
      label: "predecessor completes after near_end -> successor runs immediately",
      emitNearEnd: true,
      predecessorStatus: "completed" as const,
      predecessorDelayMs: 40,
      handoffTimeoutMs: 500,
      abortSuccessor: false,
      expectedSuccessorStatus: "completed",
      expectedCode: undefined,
      expectSuccessorInvoked: true,
    },
    {
      label: "predecessor fails after near_end -> successor fails closed without dispatch",
      emitNearEnd: true,
      predecessorStatus: "failed" as const,
      predecessorDelayMs: 40,
      handoffTimeoutMs: 500,
      abortSuccessor: false,
      expectedSuccessorStatus: "rejected",
      expectedCode: "previous_operation_not_completed",
      expectSuccessorInvoked: false,
    },
    {
      label: "predecessor outlives handoff window -> successor fails closed with handoff_timeout",
      emitNearEnd: true,
      predecessorStatus: "completed" as const,
      predecessorDelayMs: 120,
      handoffTimeoutMs: 25,
      abortSuccessor: false,
      expectedSuccessorStatus: "rejected",
      expectedCode: "handoff_timeout",
      expectSuccessorInvoked: false,
    },
    {
      label: "queued successor aborts while waiting -> aborted_before_dispatch",
      emitNearEnd: true,
      predecessorStatus: "completed" as const,
      predecessorDelayMs: 120,
      handoffTimeoutMs: 500,
      abortSuccessor: true,
      expectedSuccessorStatus: "rejected",
      expectedCode: "aborted_before_dispatch",
      expectSuccessorInvoked: false,
    },
    {
      label: "predecessor never emitted near_end -> concurrent successor dispatches without waiting",
      emitNearEnd: false,
      predecessorStatus: "completed" as const,
      predecessorDelayMs: 60,
      handoffTimeoutMs: 500,
      abortSuccessor: false,
      expectedSuccessorStatus: "completed",
      expectedCode: undefined,
      expectSuccessorInvoked: true,
    },
    {
      label: "predecessor emits important non-near-end progress -> concurrent successor does not wait",
      emitStage: "milestone" as const,
      predecessorStatus: "completed" as const,
      predecessorDelayMs: 60,
      handoffTimeoutMs: 500,
      abortSuccessor: false,
      expectedSuccessorStatus: "completed",
      expectedCode: undefined,
      expectSuccessorInvoked: true,
    },
  ] as const;

  for (const entry of cases) {
    await t.test(entry.label, async () => {
      const root = await mkdtemp(join(tmpdir(), "b06-handoff-"));
      try {
        let now = 1_000;
        const store = createFileOperationStore({ directory: root });
        const ledger = createMinecraftOperationLedger({
          store,
          namespace: "ns:handoff",
          binding: BINDING,
          readWorld: () => ({
            ...WORLD,
            characterId: "char-1",
            ownerId: "owner-1",
            dimension: "overworld",
            sourceEpoch: 1,
            environmentRevision: "rev-1",
          }),
          now: () => (now += 1),
        });
        const firstId = makeIdentity("first");
        const secondId = makeIdentity("second");
        let releaseFirst!: () => void;
        const firstReady = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        let finishFirst!: () => void;
        const firstGate = new Promise<void>((resolve) => {
          finishFirst = resolve;
        });
        let secondInvoked = false;
        let firstDone = false;
        const firstImpl: MinecraftBaseActionImplementation = {
          identity: firstId,
          async invoke(request) {
            if ("emitStage" in entry && entry.emitStage !== undefined) {
              await request.reportProgress?.({
                important: true,
                stage: entry.emitStage,
                fraction: 0.7,
                summary: `first ${entry.emitStage}`,
              });
            } else if ("emitNearEnd" in entry && entry.emitNearEnd) {
              await request.reportProgress?.({
                important: true,
                stage: "near_end",
                fraction: 0.7,
                summary: "first nearing completion",
              });
            }
            releaseFirst();
            await firstGate;
            firstDone = true;
            return makeReceipt(request.operationId, entry.predecessorStatus);
          },
        };
        let secondStartedBeforeFirstDone = false;
        const secondImpl: MinecraftBaseActionImplementation = {
          identity: secondId,
          async invoke(request) {
            secondInvoked = true;
            secondStartedBeforeFirstDone = !firstDone;
            return makeReceipt(request.operationId, "completed");
          },
        };
        const port = createMinecraftOperationPort({
          binding: BINDING,
          ledger,
          implementations: [firstImpl, secondImpl],
          getEnvironment: async () => ENV,
          now: () => (now += 1),
          nearEndHandoffTimeoutMs: entry.handoffTimeoutMs,
        });
        const firstBase = (await port.getBaseImplementation(firstId))!;
        const secondBase = (await port.getBaseImplementation(secondId))!;

        const firstPromise = firstBase.invoke({
          operationId: `op-first-${entry.label}`,
          implementation: firstId,
          inputs: {},
          reservedEffects: [],
        });
        await firstReady;

        const abortController = new AbortController();
        const secondPromise = secondBase.invoke({
          operationId: `op-second-${entry.label}`,
          implementation: secondId,
          inputs: {},
          reservedEffects: [],
          signal: abortController.signal,
        });
        if (entry.abortSuccessor) {
          // Wait one tick so secondBase is inside waitForHandoff, then abort.
          await new Promise((resolve) => setTimeout(resolve, 10));
          abortController.abort();
          const secondRes = await secondPromise;
          finishFirst();
          const firstRes = await firstPromise;
          assert.equal(firstRes.status, entry.predecessorStatus);
          assert.equal(secondRes.status, entry.expectedSuccessorStatus);
          assert.equal(secondRes.error?.code, entry.expectedCode);
          assert.equal(secondInvoked, entry.expectSuccessorInvoked);
          return;
        }
        if (entry.expectedCode === "handoff_timeout") {
          const secondRes = await secondPromise;
          finishFirst();
          const firstRes = await firstPromise;
          assert.equal(firstRes.status, entry.predecessorStatus);
          assert.equal(secondRes.status, entry.expectedSuccessorStatus);
          assert.equal(secondRes.error?.code, entry.expectedCode);
          assert.equal(secondInvoked, entry.expectSuccessorInvoked);
          return;
        }
        const expectNoWait =
          ("emitNearEnd" in entry && !entry.emitNearEnd) ||
          ("emitStage" in entry && (entry.emitStage as string) !== "near_end");
        if (expectNoWait) {
          const secondRes = await secondPromise;
          assert.equal(secondStartedBeforeFirstDone, true);
          finishFirst();
          const firstRes = await firstPromise;
          assert.equal(firstRes.status, entry.predecessorStatus);
          assert.equal(secondRes.status, entry.expectedSuccessorStatus);
          assert.equal(secondInvoked, entry.expectSuccessorInvoked);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        finishFirst();
        const [firstRes, secondRes] = await Promise.all([
          firstPromise,
          secondPromise,
        ]);
        assert.equal(firstRes.status, entry.predecessorStatus);
        assert.equal(secondRes.status, entry.expectedSuccessorStatus);
        if (entry.expectedCode !== undefined) {
          assert.equal(secondRes.error?.code, entry.expectedCode);
        }
        assert.equal(secondInvoked, entry.expectSuccessorInvoked);
        if (entry.expectSuccessorInvoked) {
          assert.equal(secondStartedBeforeFirstDone, false);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("operation port rejects a third caller while a single-slot handoff is waiting and validates timeout config", async () => {
  const root = await mkdtemp(join(tmpdir(), "b06-handoff-3rd-"));
  try {
    let now = 1_000;
    const store = createFileOperationStore({ directory: root });
    const ledger = createMinecraftOperationLedger({
      store,
      namespace: "ns:handoff3",
      binding: BINDING,
      readWorld: () => ({
        ...WORLD,
        characterId: "char-1",
        ownerId: "owner-1",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
      }),
      now: () => (now += 1),
    });
    assert.throws(
      () =>
        createMinecraftOperationPort({
          binding: BINDING,
          ledger,
          implementations: [],
          getEnvironment: async () => ENV,
          now: () => (now += 1),
          nearEndHandoffTimeoutMs: 0,
        }),
      RangeError
    );

    const firstId = makeIdentity("first3");
    const secondId = makeIdentity("second3");
    const thirdId = makeIdentity("third3");
    const observationId = makeIdentity("entity_observe");
    let releaseFirstReady!: () => void;
    const firstReady = new Promise<void>((resolve) => {
      releaseFirstReady = resolve;
    });
    let finishFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    let thirdInvoked = false;
    const port = createMinecraftOperationPort({
      binding: BINDING,
      ledger,
      implementations: [
        {
          identity: firstId,
          async invoke(request) {
            await request.reportProgress?.({
              important: true,
              stage: "near_end",
              fraction: 0.8,
              summary: "almost done",
            });
            releaseFirstReady();
            await firstGate;
            return makeReceipt(request.operationId, "completed");
          },
        },
        {
          identity: secondId,
          async invoke(request) {
            return makeReceipt(request.operationId, "completed");
          },
        },
        {
          identity: thirdId,
          async invoke(request) {
            thirdInvoked = true;
            return makeReceipt(request.operationId, "completed");
          },
        },
        {
          identity: observationId,
          readOnly: true,
          async invoke(request) {
            finishFirst();
            return makeReceipt(request.operationId, "completed");
          },
        },
      ],
      getEnvironment: async () => ENV,
      now: () => (now += 1),
      nearEndHandoffTimeoutMs: 500,
    });
    const firstBase = (await port.getBaseImplementation(firstId))!;
    const secondBase = (await port.getBaseImplementation(secondId))!;
    const thirdBase = (await port.getBaseImplementation(thirdId))!;

    const firstPromise = firstBase.invoke({
      operationId: "op-1",
      implementation: firstId,
      inputs: {},
      reservedEffects: [],
    });
    await firstReady;

    const secondPromise = secondBase.invoke({
      operationId: "op-2",
      implementation: secondId,
      inputs: {},
      reservedEffects: [],
    });
    // Wait one microtask tick so secondBase occupies the single handoff slot.
    await new Promise((resolve) => setTimeout(resolve, 5));

    const thirdRes = await thirdBase.invoke({
      operationId: "op-3",
      implementation: thirdId,
      inputs: {},
      reservedEffects: [],
    });
    assert.equal(thirdRes.status, "rejected");
    assert.equal(thirdRes.error?.code, "handoff_slot_occupied");
    assert.equal(thirdInvoked, false);

    const observation = (await port.getBaseImplementation(observationId))!;
    const observed = await observation.invoke({
      operationId: "op-observe", implementation: observationId, inputs: {}, reservedEffects: [],
    });
    finishFirst();
    const [firstRes, secondRes] = await Promise.all([firstPromise, secondPromise]);
    assert.equal(observed.status, "completed", observed.error?.code);
    assert.equal(firstRes.status, "completed");
    assert.equal(secondRes.status, "completed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("travel reports near_end only at a qualifying measured waypoint", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  await harness.observe(flatWorldObservations({ minX: -1, maxX: 25, minZ: -1, maxZ: 1, floorY: 63, airTop: 66 }));

  for (const [distance, milestones] of [
    [5, []],
    [7, []],
    [8, [["near_end", 0.5, 4]]],
    [10, [["near_end", 0.5, 5]]],
    [24, [["near_end", 0.75, 6]]],
  ] as const) {
    await t.test(`${distance}-block walk`, async () => {
      const body = createFakeBody({
        // Each walk window runs out of time after one measured waypoint.
        walk: async ({ waypoints }) => {
          body.setPosition(waypoints[0]!);
          return {
            ...makeReceipt(`walk-${body.calls.walkWaypoints}`, "partial"),
            actionType: "walk_waypoints",
            stopReason: "time_limit",
            waypointProgress: { reached: 1, total: waypoints.length },
          };
        },
      });
      const navigation = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
      const updates: MinecraftNavigationProgressUpdate[] = [];
      const result = await navigation.travelTo({
        delegationId: `walk-${distance}`,
        target: { kind: "feet", position: { x: distance + 0.5, y: 64, z: 0.5 } },
        arrival: { kind: "exact" },
        onProgress: (update) => updates.push(update),
      });
      assert.equal(result.status, "ARRIVED", result.summary);
      assert.deepEqual(
        updates.map(({ stage, fraction, remainingDistance }) => [stage, fraction, remainingDistance]),
        milestones
      );
    });
  }
});

test("navigation emits progress-based near_end once and resolves elevated reach-block targets in 3D", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: -4,
        maxX: 24,
        minZ: -4,
        maxZ: 4,
        floorY: 63,
        airTop: 68,
      })
    );
    await harness.observe([
      blockStateObservation({ x: 5, y: 67, z: 0 }, "oak_log"),
    ]);
    const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
    const nav = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });

    // Elevated reach-block target (y=67 vs feet y=64): previously horizontal
    // search could return FOUND with 0 steps while 3D eye distance > 4.5.
    const reachUpdates: MinecraftNavigationProgressUpdate[] = [];
    const reachRes = await nav.travelTo({
      delegationId: "elevated-reach",
      target: {
        kind: "reach-block",
        position: { x: 5, y: 67, z: 0 },
        expectedBlock: "oak_log",
      },
      arrival: { kind: "reach-block", radius: 4.5 },
      onProgress: (update) => reachUpdates.push(update),
    });
    assert.equal(reachRes.status, "ARRIVED", reachRes.summary);

    // Multi-segment explore_toward emits at most one progress-based near_end.
    const exploreUpdates: MinecraftNavigationProgressUpdate[] = [];
    const exploreRes = await nav.exploreToward({
      delegationId: "explore-near-end",
      direction: "E",
      distance: 10,
      maxLateral: 2,
      onProgress: (update) => exploreUpdates.push(update),
    });
    assert.equal(exploreRes.status, "STOPPED", exploreRes.summary);
    assert.equal(exploreRes.stopReason, "distance_met");
    assert.equal(exploreUpdates.length, 1);
    assert.equal(exploreUpdates[0]?.stage, "near_end");
    assert.ok(
      (exploreUpdates[0]?.fraction ?? 0) > 0 &&
        (exploreUpdates[0]?.fraction ?? 1) < 1
    );
  } finally {
    await harness.dispose();
  }
});
