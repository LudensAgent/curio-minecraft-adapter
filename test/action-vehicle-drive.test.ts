import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

async function setup(t: TestContext, name = "oak_boat", yaw = 0) {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  const vehicle = {
    id: 5, name, type: "object", isValid: true, yaw,
    position: { x: 2.5, y: 64, z: 2.5 },
  };
  bot.vehicle = vehicle;
  bot.blockAt = () => ({ name: "water", boundingBox: "empty" });
  assert.ok(adapter.actions.steerVehicle, "the real owner must expose steering");
  return { adapter, steer: adapter.actions.steerVehicle, bot, vehicle };
}

const release = { name: "steer_boat", params: { leftPaddle: false, rightPaddle: false } };

test("boat sends vanilla yaw and keeps predicted positions separate from server readback", async (t) => {
  const { steer, bot, vehicle } = await setup(t);
  const result = await steer({ targetYaw: 0, forward: true, durationMs: 100 });
  assert.deepEqual(bot._client.writes.map(({ name }) => name), [
    "steer_boat", "vehicle_move", "steer_boat", "vehicle_move", "steer_boat",
  ]);
  assert.deepEqual(bot._client.writes[0].params, { leftPaddle: true, rightPaddle: true });
  assert.deepEqual(bot._client.writes[1].params, { x: 2.5, y: 64, z: 2.13, yaw: 180, pitch: 0 });
  const second = bot._client.writes[3].params as { z: number };
  assert.ok(second.z < 1.77 && second.z > 1.75);
  assert.deepEqual(bot._client.writes.at(-1), release);
  assert.deepEqual(vehicle.position, { x: 2.5, y: 64, z: 2.5 });
  assert.equal(result.sdkOutcome, "returned");
  assert.equal(result.observedOutcome, "not_observed");
  assert.equal(result.effectsKnown, false);
});

test("raft turns along the shorter arc and uses the opposite paddle for each turn", async (t) => {
  for (const [initial, target, yaw, paddles] of [
    [350, 35, 168, { leftPaddle: false, rightPaddle: true }],
    [10, 325, 192, { leftPaddle: true, rightPaddle: false }],
  ] as const) {
    const { steer, bot } = await setup(t, "bamboo_chest_raft", initial * Math.PI / 180);
    await steer({ targetYaw: target * Math.PI / 180, forward: true, durationMs: 50 });
    assert.deepEqual(bot._client.writes[0].params, paddles);
    const move = bot._client.writes[1].params as { x: number; z: number; yaw: number };
    assert.equal(move.x, 2.5);
    assert.equal(move.z, 2.5);
    assert.ok(Math.abs(move.yaw - yaw) < 1e-8);
  }
});

test("boat stops when its hull would overlap a wall outside the center path", async (t) => {
  const { steer, bot } = await setup(t);
  bot.blockAt = ({ x, y, z }) =>
    y === 64 && x === 1 && z === 1
      ? { name: "stone", boundingBox: "block" }
      : { name: "water", boundingBox: "empty" };
  const result = await steer({ targetYaw: 0, forward: true, durationMs: 100 });
  assert.equal(result.stopReason, "vehicle_obstructed");
  assert.equal(result.sdkOutcome, "not_invoked");
  assert.deepEqual(bot._client.writes, []);
});

test("boat glides through surface lily_pad instead of aborting as obstructed", async (t) => {
  const { steer, bot } = await setup(t);
  bot.blockAt = ({ x, y, z }) =>
    y === 64 && x === 1 && z === 1
      ? { name: "lily_pad", boundingBox: "block" }
      : { name: "water", boundingBox: "empty" };
  const result = await steer({ targetYaw: 0, forward: true, durationMs: 100 });
  assert.equal(result.stopReason, null);
  assert.equal(result.sdkOutcome, "returned");
  assert.ok(bot._client.writes.some(({ name }) => name === "vehicle_move"));
});

test("boat crawls on dry ground and refuses unreadable hull cells", async (t) => {
  const { steer, bot } = await setup(t);
  bot.blockAt = ({ y }) => y < 64
    ? { name: "stone", boundingBox: "block" }
    : { name: "air", boundingBox: "empty" };
  await steer({ targetYaw: 0, forward: true, durationMs: 50 });
  assert.deepEqual(bot._client.writes[1].params, { x: 2.5, y: 64, z: 2.46, yaw: 180, pitch: 0 });
  bot.blockAt = ({ x, y, z }) => x === 1 && y === 64 && z === 1
    ? null
    : { name: "water", boundingBox: "empty" };
  const result = await steer({ targetYaw: 0, forward: true, durationMs: 50 });
  assert.equal(result.stopReason, "vehicle_terrain_unknown");
  assert.equal(bot._client.writes.filter(({ name }) => name === "vehicle_move").length, 1);
});

test("boat stops above unloaded or unsupported terrain", async (t) => {
  const { steer, bot } = await setup(t);
  for (const [floor, reason] of [
    [null, "vehicle_terrain_unknown"],
    [{ name: "air", boundingBox: "empty" }, "vehicle_unsupported_surface"],
  ] as const) {
    bot.blockAt = ({ y }) => y < 64 ? floor : { name: "air", boundingBox: "empty" };
    const result = await steer({ targetYaw: 0, forward: true, durationMs: 50 });
    assert.equal(result.stopReason, reason);
  }
  assert.deepEqual(bot._client.writes, []);
});

test("boat cancellation revokes movement and releases paddles", async (t) => {
  const { steer, bot } = await setup(t);
  const controller = new AbortController();
  const write = bot._client.write.bind(bot._client);
  bot._client.write = (name, params) => {
    const sent = write(name, params);
    if (name === "vehicle_move") controller.abort();
    return sent;
  };
  const result = await steer({ targetYaw: 0, forward: true, durationMs: 500, signal: controller.signal });
  assert.equal(result.stopReason, "aborted");
  assert.equal(result.effectsKnown, false);
  assert.deepEqual(bot._client.writes.map(({ name }) => name), ["steer_boat", "vehicle_move", "steer_boat"]);
  assert.deepEqual(bot._client.writes.at(-1), release);
});

test("cancellation during the paddle write blocks the revoked vehicle move", async (t) => {
  const { adapter, steer, bot } = await setup(t);
  const controller = new AbortController();
  const write = bot._client.write.bind(bot._client);
  bot._client.write = (name, params) => {
    const sent = write(name, params);
    if (bot._client.writes.length === 1) controller.abort();
    return sent;
  };
  const result = await steer({ targetYaw: 0, forward: true, durationMs: 100, signal: controller.signal });
  assert.equal(result.stopReason, "aborted");
  assert.deepEqual(bot._client.writes.map(({ name }) => name), ["steer_boat", "steer_boat"]);
  assert.deepEqual(bot._client.writes.at(-1), release);
  assert.ok(adapter.readActionDiagnostics().some(
    ({ kind, packet }) => kind === "write_blocked_revoked_action" && packet === "vehicle_move"
  ));
});

test("cancellation during action admission prevents a steering dispatch", async (t) => {
  const { steer, bot } = await setup(t);
  const controller = new AbortController();
  const pending = steer({ targetYaw: 0, forward: true, durationMs: 50, signal: controller.signal });
  controller.abort();
  const result = await pending;
  assert.equal(result.status, "cancelled");
  assert.equal(result.startedAt, null);
  assert.deepEqual(bot._client.writes, []);
});

test("non-boat uses moveVehicle and releases input", async (t) => {
  const { steer, bot } = await setup(t, "horse");
  const sdk = Object.assign(bot, {
    moveVehicle(left: number, forward: number) {
      bot._client.write("steer_vehicle", { left, forward });
    },
  });
  await steer({ targetYaw: Math.PI / 2, forward: true, durationMs: 50 });
  assert.deepEqual(sdk._client.writes.filter(({ name }) => name === "steer_vehicle"), [
    { name: "steer_vehicle", params: { left: 1, forward: 1 } },
    { name: "steer_vehicle", params: { left: 0, forward: 0 } },
  ]);
});

test("non-boat steering can use moveVehicle alone", async (t) => {
  const { steer, bot } = await setup(t, "horse");
  Object.defineProperty(bot._client, "write", { value: undefined });
  const inputs: { left: number; forward: number }[] = [];
  Object.assign(bot, {
    moveVehicle(left: number, forward: number) {
      inputs.push({ left, forward });
    },
  });
  await steer({ targetYaw: -Math.PI / 2, forward: false, durationMs: 50 });
  assert.deepEqual(inputs, [{ left: -1, forward: 0 }, { left: 0, forward: 0 }]);
});

test("boat stops on a clientbound correction and retains the SDK pose", async (t) => {
  const { steer, bot, vehicle } = await setup(t);
  const write = bot._client.write.bind(bot._client);
  bot._client.write = (name, params) => {
    const sent = write(name, params);
    if (name === "vehicle_move") bot._client.emit("vehicle_move", { x: 2.5, y: 64, z: 2.5, yaw: 180 });
    return sent;
  };
  const result = await steer({ targetYaw: 0, forward: true, durationMs: 150 });
  assert.equal(result.stopReason, "vehicle_corrected");
  assert.equal(result.effectsKnown, false);
  assert.equal(vehicle.position.z, 2.5);
  assert.equal(bot._client.writes.filter(({ name }) => name === "vehicle_move").length, 1);
  assert.deepEqual(bot._client.writes.at(-1), release);
});

test("boat times out with a neutral paddle packet", async (t) => {
  const { steer, bot } = await setup(t);
  const result = await steer({ targetYaw: 0, forward: true, durationMs: 500, timeoutMs: 20 });
  assert.equal(result.stopReason, "timeout");
  assert.equal(result.effectsKnown, false);
  assert.deepEqual(bot._client.writes.at(-1), release);
});

test("a send error still releases paddles and leaves the effect unknown", async (t) => {
  const { steer, bot } = await setup(t);
  const write = bot._client.write.bind(bot._client);
  bot._client.write = (name, params) => {
    if (name === "vehicle_move") throw new Error("socket write failed");
    return write(name, params);
  };
  const result = await steer({ targetYaw: 0, forward: true, durationMs: 100 });
  assert.equal(result.stopReason, "sdk_error");
  assert.equal(result.effectsKnown, false);
  assert.deepEqual(bot._client.writes.at(-1), release);
});

test("drive reads tracked vehicle progress at its final action budget", async (t) => {
  const { adapter, bot, vehicle } = await setup(t);
  const write = bot._client.write.bind(bot._client);
  bot._client.write = (name, params) => {
    const sent = write(name, params);
    // Emulate server vehicle tracking. The player's last on-foot position stays stale.
    if (name === "vehicle_move") Object.assign(vehicle.position, params);
    return sent;
  };
  const result = await createMinecraftCapabilities({ body: adapter }).driveVehicle({
    route: [{ x: 2.5, y: 64, z: 1.5 }],
    arrivalRadius: 0.5,
    maxActions: 1,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.waypointsReached, 1);
  assert.deepEqual(result.actions.map(({ actionType }) => actionType), ["steer_vehicle"]);
  assert.equal(result.position?.z, vehicle.position.z);
  assert.equal(bot.calls.some(({ method }) => ["look", "setControlState", "dismount"].includes(method)), false);
});

test("drive completes when tracked arrival coincides with a correction or timeout", async (t) => {
  for (const stopReason of ["vehicle_corrected", "timeout"] as const) {
    await t.test(stopReason, async (t) => {
      const { adapter, steer, bot, vehicle } = await setup(t);
      const write = bot._client.write.bind(bot._client);
      bot._client.write = (name, params) => {
        const sent = write(name, params);
        if (name === "vehicle_move") {
          vehicle.position.z = 2.13;
          if (stopReason === "vehicle_corrected") {
            bot._client.emit("vehicle_move", { ...vehicle.position, yaw: 180, pitch: 0 });
          }
        }
        return sent;
      };
      const body = stopReason === "timeout" ? {
        ...adapter,
        actions: { ...adapter.actions, steerVehicle: (request: Parameters<typeof steer>[0]) => steer({ ...request, timeoutMs: 20 }) },
      } : adapter;
      const result = await createMinecraftCapabilities({ body }).driveVehicle({
        route: [{ x: 2.5, y: 64, z: 1.7 }],
        arrivalRadius: 0.5,
        maxActions: 1,
      });
      assert.equal(result.actions[0].stopReason, stopReason);
      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.stopReason, null);
      assert.equal(result.waypointsReached, 1);
    });
  }
});

test("a passenger-list removal stops drive before another move", async (t) => {
  const { adapter, bot, vehicle } = await setup(t);
  const write = bot._client.write.bind(bot._client);
  bot._client.write = (name, params) => {
    const sent = write(name, params);
    if (name === "vehicle_move") bot._client.emit("set_passengers", { entityId: vehicle.id, passengers: [] });
    return sent;
  };
  const result = await createMinecraftCapabilities({ body: adapter }).driveVehicle({
    route: [{ x: 2.5, y: 64, z: -5 }],
    maxActions: 1,
  });
  assert.equal(result.stopReason, "vehicle_lost");
  assert.equal(result.riding, false);
  assert.equal(bot._client.writes.filter(({ name }) => name === "vehicle_move").length, 1);
});

test("drive preserves the riding readback when steering loses a valid vehicle", async (t) => {
  const { adapter, bot, vehicle } = await setup(t);
  const write = bot._client.write.bind(bot._client);
  bot._client.write = (name, params) => {
    const sent = write(name, params);
    if (name === "vehicle_move") vehicle.isValid = false;
    return sent;
  };
  const result = await createMinecraftCapabilities({ body: adapter }).driveVehicle({
    route: [{ x: 2.5, y: 64, z: -5 }],
    maxActions: 1,
  });
  assert.equal(result.stopReason, "vehicle_lost");
  assert.equal(result.riding, true);
});

test("a mount replacement stops steering before sending another move", async (t) => {
  const { steer, bot, vehicle } = await setup(t);
  const write = bot._client.write.bind(bot._client);
  bot._client.write = (name, params) => {
    const sent = write(name, params);
    if (name === "vehicle_move") bot.vehicle = { ...vehicle, id: 6 };
    return sent;
  };
  const result = await steer({ targetYaw: 0, forward: true, durationMs: 150 });
  assert.equal(result.stopReason, "vehicle_changed");
  assert.equal(bot._client.writes.filter(({ name }) => name === "vehicle_move").length, 1);
  assert.deepEqual(bot._client.writes.at(-1), release);
});

test("mount confirms the first boarding after an interaction with no inventory effect", async (t) => {
  const { adapter, bot, vehicle } = await setup(t);
  Reflect.deleteProperty(bot, "vehicle");
  bot.entity.vehicle = null;
  bot.entities[vehicle.id] = vehicle;
  const activate = bot.activateEntity.bind(bot);
  bot.activateEntity = async (entity) => {
    await activate(entity);
    bot.vehicle = entity;
  };
  const result = await createMinecraftCapabilities({ body: adapter }).mountVehicle({
    entityId: vehicle.id,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.actions[0].status, "unknown");
  assert.equal(result.vehicle?.entityId, String(vehicle.id));
});

test("steering rejects invalid input, unmounted vehicles, unreadable poses and unsupported transports", async (t) => {
  const { steer, bot, vehicle } = await setup(t);
  const request = { targetYaw: 0, forward: true, durationMs: 50 };
  for (const overrides of [{ targetYaw: NaN }, { durationMs: 49 }, { durationMs: 2001 }]) {
    assert.equal((await steer({ ...request, ...overrides })).stopReason, "invalid_input");
  }
  vehicle.yaw = NaN;
  assert.equal((await steer(request)).stopReason, "vehicle_pose_unknown");
  bot.vehicle = null;
  assert.equal((await steer(request)).stopReason, "not_mounted");
  bot.vehicle = { ...vehicle, name: "horse" };
  assert.equal((await steer(request)).stopReason, "unsupported");
  assert.deepEqual(bot._client.writes, []);
});
