import assert from "node:assert/strict";
import test from "node:test";

import {
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

const BLOCKED_IN_LOGIN = [
  "look",
  "block_dig",
  "block_place",
  "use_item",
  "use_entity",
  "arm_animation",
  "entity_action",
  "held_item_slot",
  "steer_vehicle",
  "steer_boat",
  "vehicle_move",
  "player_input",
  "window_click",
  "set_creative_slot",
] as const;

const REQUIRED_LOGIN_WRITES = ["position", "position_look", "flying"] as const;

test("login-phase handshake writes pass while application gameplay writes are dropped", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const initialized = adapter.initialize();
  const bot = transport.bots[0];

  for (const packet of REQUIRED_LOGIN_WRITES) {
    assert.equal(bot._client.write(packet, { login: true }), true);
  }
  for (const packet of BLOCKED_IN_LOGIN) {
    assert.equal(bot._client.write(packet, {}), false);
  }

  assert.deepEqual(
    bot._client.writes.map((write) => write.name),
    [...REQUIRED_LOGIN_WRITES]
  );
  const diagnostics = adapter.readActionDiagnostics();
  for (const packet of BLOCKED_IN_LOGIN) {
    assert.ok(
      diagnostics.some(
        (entry) => entry.kind === "write_blocked_not_ready" && entry.packet === packet
      ),
      `missing diagnostic for ${packet}`
    );
  }

  bot.emit("spawn");
  await initialized;
  await adapter.shutdown();
});

test("ready gameplay writes pass and closing writes are dropped", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  assert.equal(bot._client.write("block_dig", { status: 0 }), true);
  assert.equal(bot._client.write("use_item", {}), true);
  assert.equal(bot._client.write("steer_vehicle", { jump: 2 }), true);

  const closing = adapter.shutdown();
  assert.equal(bot._client.write("block_dig", { status: 1 }), false);
  assert.equal(bot._client.write("position", { x: 0 }), false);

  bot.emit("end", "client");
  await closing;

  assert.deepEqual(
    bot._client.writes.map((write) => write.name),
    ["block_dig", "use_item", "steer_vehicle"]
  );
  assert.ok(
    adapter
      .readActionDiagnostics()
      .some(
        (entry) =>
          entry.packet === "block_dig" &&
          (entry.kind === "write_blocked_not_ready" ||
            entry.kind === "write_blocked_stale_connection")
      )
  );
});

test("late writes from a retired connection are dropped without reaching a new owner", async () => {
  const transport = createActionTransport();
  const first = createActionAdapter(transport);
  const firstBot = await startActionAdapter(first, transport);
  firstBot.emit("end", "server closed");
  await first.shutdown();

  const second = createActionAdapter(transport);
  const secondBot = await startActionAdapter(second, transport);

  assert.equal(firstBot._client.write("block_dig", { status: 0 }), false);
  assert.equal(firstBot._client.write("position", { x: 1 }), false);
  assert.deepEqual(firstBot._client.writes, []);
  assert.ok(
    first
      .readActionDiagnostics()
      .some((entry) => entry.kind === "write_blocked_stale_connection")
  );

  secondBot._client.write("position", { x: 2 });
  assert.deepEqual(secondBot._client.writes, [{ name: "position", params: { x: 2 } }]);
  assert.equal(second.readActionDiagnostics().length, 0);

  await second.shutdown();
});

test("the B03 implicit respawn guard survives the B05 write admission", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const initialized = adapter.initialize();
  const bot = transport.bots[0];

  assert.equal(bot._client.write("client_command", { action: 0 }), false);
  assert.equal(bot._client.write("client_command", { actionId: 0 }), false);
  assert.equal(bot._client.write("client_command", { payload: 0 }), false);
  assert.equal(bot._client.write("client_command", {}), false);
  assert.equal(bot._client.write("client_command", null), true);
  assert.equal(bot._client.write("client_command", { actionId: 1 }), true);

  bot.emit("spawn");
  await initialized;
  assert.equal(bot._client.write("client_command", { actionId: 0 }), false);
  assert.equal(bot._client.write("client_command", { actionId: 1 }), true);

  assert.deepEqual(
    bot._client.writes.map((write) => write.name),
    ["client_command", "client_command", "client_command"]
  );
  await adapter.shutdown();
});

test("cancellation stops further action writes and releases held controls", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const controller = new AbortController();

  const pending = adapter.actions.pressKeys({
    keys: { forward: true, jump: true },
    durationMs: 5000,
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(bot.controls.forward, true);
  assert.equal(bot.controls.jump, true);

  controller.abort();
  const result = await pending;

  assert.equal(bot.controls.forward, false);
  assert.equal(bot.controls.jump, false);
  assert.ok(result.status === "cancelled" || result.status === "partial");
  assert.equal(result.stopReason, "aborted");
  assert.ok(result.controlState);
  assert.equal(result.controlState.releaseConfirmed, true);

  const before = bot.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(bot.calls.length, before, "no SDK call may follow the cancellation");
  await adapter.shutdown();
});

test("shutdown during a held control releases it and rejects new actions", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const pending = adapter.actions.pressKeys({
    keys: { forward: true },
    durationMs: 5000,
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(bot.controls.forward, true);

  const closing = adapter.shutdown();
  const result = await pending;
  assert.equal(bot.controls.forward, false);
  assert.ok(result.status === "cancelled" || result.status === "partial");
  assert.equal(result.stopReason, "shutdown");

  const after = await adapter.actions.look({ yaw: 0, pitch: 0 });
  assert.equal(after.status, "rejected");
  assert.equal(after.stopReason, "not_ready");

  bot.emit("end", "client");
  await closing;
});

test("an unconfirmed control release is reported as unknown and diagnosed", async () => {
  const transport = createActionTransport({ items: [] });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.failControlRelease = true;

  const result = await adapter.actions.pressKeys({
    keys: { forward: true },
    durationMs: 50,
  });

  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "control_release_unconfirmed");
  assert.equal(result.effectsKnown, false);
  assert.ok(
    adapter
      .readActionDiagnostics()
      .some((entry) => entry.kind === "control_release_unconfirmed")
  );
  await adapter.shutdown();
});

test("an unverifiable control release is not reported as completed", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.hideControlState = true;

  const result = await adapter.actions.pressKeys({
    keys: { forward: true },
    durationMs: 50,
  });

  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "control_release_unconfirmed");
  assert.equal(result.controlState?.releaseConfirmed, false);
  assert.equal(bot.controls.forward, false);
  await adapter.shutdown();
});


test("a failure while pressing the second control releases the first", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.failControlPress = "jump";

  const result = await adapter.actions.pressKeys({
    keys: { forward: true, jump: true },
    durationMs: 100,
  });

  assert.equal(result.status, "unknown");
  assert.equal(result.sdkOutcome, "threw");
  assert.equal(bot.controls.forward, false);
  assert.equal(bot.controls.jump, false);
  await adapter.shutdown();
});

test("a missing control-state readback is not reported as a confirmed release", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  Object.defineProperty(bot, "getControlState", { value: undefined, configurable: true });

  const result = await adapter.actions.pressKeys({
    keys: { forward: true },
    durationMs: 50,
  });

  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "control_release_unconfirmed");
  assert.equal(result.controlState?.releaseConfirmed, false);
  assert.equal(bot.controls.forward, false);
  await adapter.shutdown();
});
