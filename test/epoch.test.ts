import assert from "node:assert/strict";
import test from "node:test";

import { MinecraftAdapterError } from "../src/index.ts";
import type { MinecraftAdapter } from "../src/index.ts";
import { createAdapter, createTransport, start } from "./fixtures/fake-transport.ts";

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function expectClosed(adapter: MinecraftAdapter, reason: RegExp): Promise<void> {
  await assert.rejects(adapter.initialize(), (error: unknown) => {
    assert.ok(error instanceof MinecraftAdapterError);
    assert.equal(error.code, "closed");
    assert.match(error.message, reason);
    return true;
  });
}

test("late events from a retired connection cannot mutate the owner", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport);
  await start(adapter, transport);
  const bot = transport.bots[0];

  const closing = adapter.shutdown();
  bot.emit("end", "client");
  await closing;

  const ended = adapter.readEnvironmentIdentity();
  assert.equal(ended.sourceEpoch, 2);
  assert.equal(ended.dimension, "unknown");

  bot.emit("spawn");
  bot.game = { dimension: "the_nether" };
  bot.emit("game");
  bot.emit("kicked", "banned");
  bot.emit("error", new Error("late error"));
  bot.emit("end", "late end");
  await settle();

  assert.deepEqual(adapter.readEnvironmentIdentity(), ended);
  await expectClosed(adapter, /closed by shutdown/);
  assert.equal(transport.calls.length, 1);
});

test("a kicked-before-spawn connection treats end and spawn as late callbacks", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport);
  const initialized = adapter.initialize();
  const bot = transport.bots[0];

  bot.emit("kicked", "not whitelisted");
  await assert.rejects(initialized, (error: unknown) => {
    assert.ok(error instanceof MinecraftAdapterError);
    assert.equal(error.code, "kicked");
    return true;
  });

  const ended = adapter.readEnvironmentIdentity();
  assert.equal(ended.sourceEpoch, 2);
  assert.equal(ended.environmentRevision, "minecraft-env:2:ended:unknown:127.0.0.1:25565");

  bot.emit("end", "kicked");
  bot.emit("spawn");
  bot.emit("game");
  await settle();

  assert.deepEqual(adapter.readEnvironmentIdentity(), ended);
  await expectClosed(adapter, /not whitelisted/);
  assert.equal(bot.terminations.length, 1);
  assert.equal(transport.calls.length, 1);
});

test("an initialize timeout rotates the epoch and ignores a late spawn", async () => {
  const transport = createTransport("end-only");
  const adapter = createAdapter(transport, { initializeTimeoutMs: 20 });

  await assert.rejects(adapter.initialize(), (error: unknown) => {
    assert.ok(error instanceof MinecraftAdapterError);
    assert.equal(error.code, "initialize_timeout");
    return true;
  });

  const ended = adapter.readEnvironmentIdentity();
  assert.equal(ended.sourceEpoch, 2);
  assert.equal(ended.dimension, "unknown");

  const bot = transport.bots[0];
  bot.emit("spawn");
  bot.emit("end", "timeout");
  await adapter.shutdown();

  assert.deepEqual(adapter.readEnvironmentIdentity(), ended);
  assert.equal(bot.terminations.length, 1);
  assert.equal(transport.calls.length, 1);
});

test("a replacement owner keeps its own epoch and ignores the closed owner's events", async () => {
  const firstTransport = createTransport();
  const first = createAdapter(firstTransport);
  await start(first, firstTransport);
  const firstBot = firstTransport.bots[0];
  const closing = first.shutdown();
  firstBot.emit("end", "client");
  await closing;

  const secondTransport = createTransport();
  const second = createAdapter(secondTransport);
  await start(second, secondTransport);
  const secondIdentity = second.readEnvironmentIdentity();
  assert.equal(secondIdentity.sourceEpoch, 1);
  assert.equal(secondIdentity.dimension, "overworld");

  firstBot.emit("spawn");
  firstBot.emit("game");
  firstBot.emit("kicked", "late");
  firstBot.emit("end", "late");
  await settle();

  assert.deepEqual(second.readEnvironmentIdentity(), secondIdentity);
  assert.equal(firstTransport.calls.length, 1);
  assert.equal(secondTransport.calls.length, 1);

  const secondClosing = second.shutdown();
  secondTransport.bots[0].emit("end", "client");
  await secondClosing;
});
