import assert from "node:assert/strict";
import test from "node:test";

import {
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";
import type { MinecraftActionType } from "../src/actions/types.ts";

const ACTION_CALLS: ReadonlyArray<{
  readonly type: MinecraftActionType;
  readonly invoke: (adapter: ReturnType<typeof createActionAdapter>) => Promise<unknown>;
}> = [
  { type: "look", invoke: (adapter) => adapter.actions.look({ yaw: 0, pitch: 0.2 }) },
  {
    type: "press_keys",
    invoke: (adapter) => adapter.actions.pressKeys({ keys: { forward: true }, durationMs: 100 }),
  },
  {
    type: "move_step",
    invoke: (adapter) => adapter.actions.moveStep({ direction: "N", distance: 0.5 }),
  },
  {
    type: "mine_cell",
    invoke: (adapter) =>
      adapter.actions.mineCell({ position: { x: 0, y: 63, z: 0 } }),
  },
  {
    type: "place_cell",
    invoke: (adapter) =>
      adapter.actions.placeCell({
        position: { x: 1, y: 64, z: 0 },
        item: "stone",
        support: { x: 0, y: 64, z: 0 },
        face: "east",
      }),
  },
  {
    type: "interact",
    invoke: (adapter) =>
      adapter.actions.interact({
        target: { kind: "block", position: { x: 1, y: 64, z: 0 } },
        item: null,
      }),
  },
  {
    type: "use_item",
    invoke: (adapter) =>
      adapter.actions.useItem({ item: "stick", target: { kind: "self" } }),
  },
  {
    type: "hit_entity",
    invoke: (adapter) => adapter.actions.hitEntity({ entityId: 7 }),
  },
  {
    type: "equip",
    invoke: (adapter) => adapter.actions.equip({ item: "stone", destination: "hand" }),
  },
  { type: "dismount", invoke: (adapter) => adapter.actions.dismount({}) },
];

test("every action fails closed before the first spawn without writing gameplay packets", async (t) => {
  for (const entry of ACTION_CALLS) {
    await t.test(entry.type, async () => {
      const transport = createActionTransport();
      const adapter = createActionAdapter(transport);
      const initialized = adapter.initialize();
      const bot = transport.bots[0];

      const result = (await entry.invoke(adapter)) as {
        actionType: string;
        status: string;
        stopReason: string | null;
        acceptedAt: number | null;
        startedAt: number | null;
        sdkOutcome: string;
        beforeCaptureId: string | null;
        afterCaptureId: string | null;
      };

      assert.equal(result.actionType, entry.type);
      assert.equal(result.status, "rejected");
      assert.equal(result.stopReason, "not_ready");
      assert.equal(result.acceptedAt, null);
      assert.equal(result.startedAt, null);
      assert.equal(result.sdkOutcome, "not_invoked");
      assert.equal(result.beforeCaptureId, null);
      assert.equal(result.afterCaptureId, null);
      assert.deepEqual(bot._client.writes, []);
      assert.equal(methods(bot).includes("dig"), false);
      assert.equal(methods(bot).includes("placeBlock"), false);

      bot.emit("spawn");
      await initialized;
      await adapter.shutdown();
    });
  }
});

test("actions reject while closing and after end", async (t) => {
  await t.test("closing", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const closing = adapter.shutdown();
    const result = await adapter.actions.look({ yaw: 1, pitch: 0.1 });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "not_ready");
    assert.deepEqual(bot._client.writes, []);

    bot.emit("end", "client");
    await closing;
  });

  await t.test("ended", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.emit("end", "server");
    await adapter.shutdown();

    const result = await adapter.actions.pressKeys({ keys: { jump: true }, durationMs: 100 });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "not_ready");
    assert.equal(bot.controls.jump, false);
  });
});

test("a concurrent action is rejected instead of overwriting control ownership", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const first = adapter.actions.pressKeys({ keys: { forward: true }, durationMs: 400 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = await adapter.actions.look({ yaw: 0.5, pitch: 0.1 });

  assert.equal(second.status, "rejected");
  assert.equal(second.stopReason, "action_in_progress");
  assert.equal(methods(bot).filter((name) => name === "look").length, 0);
  assert.ok(
    adapter.readActionDiagnostics().some((diagnostic) => diagnostic.kind === "concurrent_action_rejected")
  );

  const done = await first;
  assert.equal(done.status, "completed");
  assert.equal(bot.controls.forward, false);
  await adapter.shutdown();
});

test("look completes only when the observed pose matches the request", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const before = adapter.readEnvironmentIdentity();

  const result = await adapter.actions.look({ yaw: Math.PI / 2, pitch: -0.3 });

  assert.equal(result.status, "completed");
  assert.equal(result.actionType, "look");
  assert.equal(result.sdkOutcome, "returned");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.effectsKnown, true);
  assert.equal(result.attribution, "exact_target_effect");
  assert.equal(result.sourceEpoch, before.sourceEpoch);
  assert.equal(result.environmentRevision, before.environmentRevision);
  assert.ok(result.beforeCaptureId);
  assert.ok(result.afterCaptureId);
  assert.notEqual(result.beforeCaptureId, result.afterCaptureId);
  assert.equal(bot.entity.yaw, Math.PI / 2);
  assert.equal(bot.entity.pitch, -0.3);
  assert.deepEqual(result.expectedEffects.map((effect) => effect.kind), ["self.pose"]);
  assert.deepEqual(result.observedEffects.map((effect) => effect.kind), ["self.pose"]);
  assert.match(result.summary, /look/);
  assert.deepEqual(bot._client.writes, []);
  await adapter.shutdown();
});
