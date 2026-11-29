import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import type { MinecraftBlockPosition } from "../src/perception/snapshot.ts";
import { createAdapter, createTransport, start } from "./fixtures/fake-transport.ts";

test("portal footprints wait for a destination pose and a loaded support cell", async (t) => {
  for (const event of ["forcedMove", "move", "spawn"]) {
    await t.test(event, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport);
      await start(adapter, transport);
      const bot = Object.assign(transport.bots[0]!, {
        entity: { position: { x: 100.5, y: 70, z: -268.5 }, onGround: true },
        health: 20,
      });
      const poll = (dimension: string) => {
        const snapshot = adapter.captureSnapshot({ includeNotableBlocks: false });
        assert.equal(snapshot.dimension, dimension);
        return adapter.readFootprints().filter((fact) => fact.dimension === dimension).map((fact) => fact.position);
      };

      const overworldEntrance = { x: 100, y: 70, z: -269 };
      assert.deepEqual(poll("overworld"), [overworldEntrance], "spawn with no blockAt");
      let loaded = { x: 100, y: 69, z: -269 };
      Object.assign(bot, {
        blockAt: (p: MinecraftBlockPosition) =>
          p.x === loaded.x && p.y === loaded.y && p.z === loaded.z ? { name: "air", position: p } : null,
      });
      bot.game = { dimension: "minecraft:the_nether" };
      bot.emit("game");
      bot.emit("respawn");
      assert.deepEqual(poll("the_nether"), [], "old portal still appears grounded on a loaded cell");

      bot.entity.position = { x: 15.875, y: 64.5, z: -16.125 };
      bot.emit(event);
      assert.deepEqual(poll("the_nether"), [], "destination position arrived before its chunk");
      loaded = { x: 16, y: 64, z: -16 };
      assert.deepEqual(poll("the_nether"), [{ x: 15, y: 64, z: -17 }], "only the diagonal corner is loaded");

      bot.game = { dimension: "minecraft:overworld" };
      bot.emit("game");
      bot.emit("respawn");
      assert.deepEqual(poll("overworld"), [overworldEntrance], "the old Nether corner is still loaded");

      bot.entity.position = { x: 108.5, y: 72, z: -260.5 };
      loaded = { x: 108, y: 71, z: -261 };
      assert.deepEqual(poll("overworld"), [overworldEntrance], "the return chunk loaded before the pose event");
      bot.emit(event);
      assert.deepEqual(poll("overworld"), [overworldEntrance, { x: 108, y: 72, z: -261 }], "settled return visit");

      bot.emit("end", "server disconnected");
      assert.equal(bot.listenerCount("forcedMove"), 0, "forcedMove after disconnect");
      assert.equal(bot.listenerCount("move"), 0, "move after disconnect");
      await adapter.shutdown();
    });
  }
});

test("shutdown detaches the passenger packet listener before the server confirms disconnect", async () => {
  const transport = createTransport();
  const client = new EventEmitter();
  const adapter = createAdapter(transport, {
    createBot: (options) => Object.assign(transport.createBot(options), { _client: client }),
  });
  await start(adapter, transport);
  assert.equal(client.listenerCount("set_passengers"), 1);

  const closing = adapter.shutdown();
  const listenersBeforeEnd = client.listenerCount("set_passengers");
  transport.bots[0]!.emit("end");
  await closing;
  assert.equal(listenersBeforeEnd, 0);
});

test("footprints resume after death only on a living position event", async (t) => {
  for (const event of ["death", "health"]) {
    await t.test(event, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport);
      await start(adapter, transport);
      const bot = Object.assign(transport.bots[0]!, {
        entity: { position: { x: -7.5, y: 80, z: 12.5 }, onGround: true },
        health: 0,
      });
      bot.emit(event);
      adapter.captureSnapshot();
      assert.deepEqual(adapter.readFootprints(), [], "a retained standing pose at death");
      for (const signal of ["forcedMove", "move", "spawn"]) bot.emit(signal);
      bot.health = 20;
      bot.emit("health");
      adapter.captureSnapshot();
      assert.deepEqual(adapter.readFootprints(), [], "health recovered without a living position event");

      bot.emit("spawn");
      adapter.captureSnapshot();
      assert.deepEqual(adapter.readFootprints().map((fact) => fact.position), [{ x: -8, y: 80, z: 12 }]);
      const closing = adapter.shutdown();
      assert.equal(bot.listenerCount("forcedMove"), 0, "shutdown before end");
      assert.equal(bot.listenerCount("move"), 0, "shutdown before end");
      bot.emit("end");
      await closing;
    });
  }
});

test("a position event while the dimension is unknown does not settle a later dimension", async () => {
  const transport = createTransport("injected", { dimension: "unknown" });
  const adapter = createAdapter(transport);
  await start(adapter, transport);
  const bot = transport.bots[0]!;
  bot.entity = { position: { x: 8.5, y: 63, z: -4.5 }, onGround: true };
  bot.emit("forcedMove");
  bot.game = { dimension: "overworld" };
  bot.emit("game");
  adapter.captureSnapshot();
  assert.deepEqual(adapter.readFootprints(), []);

  bot.emit("move");
  adapter.captureSnapshot();
  assert.deepEqual(adapter.readFootprints().map((fact) => fact.position), [{ x: 8, y: 63, z: -5 }]);
  bot.emit("end");
  await adapter.shutdown();
});
