import assert from "node:assert/strict";
import test from "node:test";

import {
  createMinecraftActionRuntime,
  type MinecraftActionContext,
  type MinecraftActionRuntimeOptions,
} from "../src/actions/runtime.ts";
import {
  MinecraftActionInterruption,
  MinecraftActionRejection,
  type MinecraftActionOutcome,
} from "../src/actions/execution.ts";
import type { MinecraftRawEvent } from "../src/events/source.ts";
import type { MinecraftObservationSnapshot } from "../src/perception/snapshot.ts";

const BOT = { entity: { position: { x: 0.5, y: 64, z: 0.5 } } };
const CONTEXT: MinecraftActionContext = {
  state: "ready",
  connectionToken: {},
  bot: BOT,
  sourceEpoch: 1,
  environmentRevision: "rev-1",
  dimension: "overworld",
  worldIdentity: "world",
  worldGeneration: "gen",
};

const OUTCOME: MinecraftActionOutcome = {
  status: "completed",
  sdkOutcome: "returned",
  observedOutcome: "confirmed",
  stopReason: null,
  expectedEffects: [],
  observedEffects: [],
  effectsKnown: true,
  attribution: "exact_target_effect",
  evidenceRefs: [],
  summary: "ok",
};

function snapshot(captureId: string): MinecraftObservationSnapshot {
  return { captureId } as MinecraftObservationSnapshot;
}

function runtime(options: Partial<MinecraftActionRuntimeOptions> = {}) {
  return createMinecraftActionRuntime({
    adapterId: "minecraft-mineflayer",
    ownerId: "owner",
    now: () => 1000,
    readContext: () => CONTEXT,
    isCurrent: () => true,
    captureSnapshot: () => snapshot("capture"),
    subscribeEvents: async () => () => undefined,
    ...options,
  });
}

test("a capture failure before execution becomes a failed receipt instead of a thrown action", async () => {
  const instance = runtime({
    captureSnapshot: () => {
      throw new Error("capture failed");
    },
  });

  const result = await instance.run(
    { actionType: "look", target: null, inputs: {} },
    async () => OUTCOME
  );

  assert.equal(result.status, "failed");
  assert.equal(result.stopReason, "sdk_error");
  assert.equal(result.sdkOutcome, "not_invoked");
  assert.equal(result.effectsKnown, true);
  assert.equal(result.beforeCaptureId, null);
  assert.equal(result.afterCaptureId, null);
  assert.match(result.summary, /capture failed/);
});

test("an after-capture failure leaves the capture ids explicit instead of failing the action", async () => {
  let calls = 0;
  const instance = runtime({
    captureSnapshot: () => {
      calls += 1;
      if (calls > 1) throw new Error("after capture failed");
      return snapshot("before");
    },
  });

  const result = await instance.run(
    { actionType: "look", target: null, inputs: {} },
    async () => OUTCOME
  );

  assert.equal(result.status, "completed");
  assert.equal(result.beforeCaptureId, "before");
  assert.equal(result.afterCaptureId, null);
});

test("an unsubscribe failure does not replace the action outcome", async () => {
  const instance = runtime({
    subscribeEvents: async () => () => {
      throw new Error("unsubscribe failed");
    },
  });

  const result = await instance.run(
    { actionType: "look", target: null, inputs: {} },
    async () => OUTCOME
  );

  assert.equal(result.status, "completed");
  assert.equal(result.beforeCaptureId, "capture");
  assert.equal(result.afterCaptureId, "capture");
});

test("one action at a time is a runtime invariant, not a caller convention", async () => {
  const instance = runtime();
  const gate: { release: (() => void) | null } = { release: null };
  const pending = instance.run(
    { actionType: "look", target: null, inputs: {} },
    () =>
      new Promise((resolve) => {
        gate.release = () => resolve(OUTCOME);
      })
  );
  await new Promise((resolve) => setImmediate(resolve));

  const rejected = await instance.run(
    { actionType: "look", target: null, inputs: {} },
    async () => OUTCOME
  );
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.stopReason, "action_in_progress");
  assert.equal(instance.diagnostics().length, 1);

  gate.release?.();
  await pending;
});


const WINDOW_EVENT: MinecraftRawEvent = {
  sourceId: "minecraft-mineflayer",
  sourceEpoch: "epoch-1",
  sourceEventId: "event-1",
  sequence: 1,
  receivedAt: 900,
  facts: { type: "chat.message", username: "Steve", text: "hi" },
};

test("interrupted and rejected outcomes keep the events observed in their window", async () => {
  const instance = runtime({
    subscribeEvents: async (listener) => {
      listener(WINDOW_EVENT);
      return () => undefined;
    },
  });

  const interrupted = await instance.run(
    { actionType: "look", target: null, inputs: {} },
    async () => {
      throw new MinecraftActionInterruption("timeout", "test timeout");
    }
  );
  assert.deepEqual(interrupted.sourceEventIds, ["event-1"]);
  assert.deepEqual(interrupted.eventSequences, [1]);
  assert.ok(interrupted.evidenceRefs.includes("event:event-1"));

  const rejected = await instance.run(
    { actionType: "look", target: null, inputs: {} },
    async () => {
      throw new MinecraftActionRejection("stale_target", "test rejection");
    }
  );
  assert.deepEqual(rejected.sourceEventIds, ["event-1"]);
  assert.deepEqual(rejected.eventSequences, [1]);
});


test("a failed outcome also keeps the events observed in its window", async () => {
  const instance = runtime({
    subscribeEvents: async (listener) => {
      listener(WINDOW_EVENT);
      return () => undefined;
    },
  });

  const failed = await instance.run(
    { actionType: "look", target: null, inputs: {} },
    async () => {
      throw new Error("boom");
    }
  );
  assert.deepEqual(failed.sourceEventIds, ["event-1"]);
  assert.deepEqual(failed.eventSequences, [1]);
  assert.ok(failed.evidenceRefs.includes("event:event-1"));
});
