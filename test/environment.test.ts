import assert from "node:assert/strict";
import test from "node:test";

import { createAdapter, createTransport, start } from "./fixtures/fake-transport.ts";

const SERVER = "127.0.0.1:25565";
const IDLE_REVISION = `minecraft-env:0:idle:unknown:${SERVER}`;
const STARTING_REVISION = `minecraft-env:1:starting:unknown:${SERVER}`;
const READY_REVISION = `minecraft-env:1:ready:overworld:${SERVER}`;
const CLOSING_REVISION = `minecraft-env:1:closing:unknown:${SERVER}`;
const ENDED_REVISION = `minecraft-env:2:ended:unknown:${SERVER}`;

const GAME_VERSION = { scheme: "minecraft-java", value: "1.20.1" };

test("the owner reports one environment identity across its lifecycle", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport);

  const initialIdentity = adapter.readEnvironmentIdentity();
  const ownerId = initialIdentity.ownerId;
  assert.equal(typeof ownerId, "string");
  assert.ok(ownerId.length > 0);
  assert.deepEqual(initialIdentity, {
    gameVersion: GAME_VERSION,
    serverIdentity: SERVER,
    worldIdentity: SERVER,
    dimension: "unknown",
    sourceEpoch: 0,
    environmentRevision: IDLE_REVISION,
    ownerId,
  });

  const initialized = adapter.initialize();
  assert.deepEqual(adapter.readEnvironmentIdentity(), {
    gameVersion: GAME_VERSION,
    serverIdentity: SERVER,
    worldIdentity: SERVER,
    dimension: "unknown",
    sourceEpoch: 1,
    environmentRevision: STARTING_REVISION,
    ownerId,
  });

  const bot = transport.bots[0];
  bot.emit("spawn");
  await initialized;

  const ready = adapter.readEnvironmentIdentity();
  assert.deepEqual(ready, {
    gameVersion: GAME_VERSION,
    serverIdentity: SERVER,
    worldIdentity: SERVER,
    dimension: "overworld",
    sourceEpoch: 1,
    environmentRevision: READY_REVISION,
    ownerId,
  });

  const l4 = adapter.getSkillAdapterPort({ portId: "l4-port", scopeId: "l4-scope" });
  assert.deepEqual(l4.binding, { portId: "l4-port", scopeId: "l4-scope" });
  assert.deepEqual(await l4.getEnvironment(), {
    adapterId: "minecraft-mineflayer",
    gameId: "minecraft",
    gameVersion: GAME_VERSION,
    environmentRevision: READY_REVISION,
    capabilities: [],
  });

  const closing = adapter.shutdown();
  assert.deepEqual(adapter.readEnvironmentIdentity(), {
    gameVersion: GAME_VERSION,
    serverIdentity: SERVER,
    worldIdentity: SERVER,
    dimension: "unknown",
    sourceEpoch: 1,
    environmentRevision: CLOSING_REVISION,
    ownerId,
  });

  bot.emit("end", "client");
  await closing;
  assert.deepEqual(adapter.readEnvironmentIdentity(), {
    gameVersion: GAME_VERSION,
    serverIdentity: SERVER,
    worldIdentity: SERVER,
    dimension: "unknown",
    sourceEpoch: 2,
    environmentRevision: ENDED_REVISION,
    ownerId,
  });
  assert.deepEqual(await l4.getEnvironment(), {
    adapterId: "minecraft-mineflayer",
    gameId: "minecraft",
    gameVersion: GAME_VERSION,
    environmentRevision: ENDED_REVISION,
    capabilities: [],
  });
});

test("composition world identity is preserved and defaults to the legacy host:port value", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { worldIdentity: "ludens:fixture-world" });

  assert.equal(adapter.readEnvironmentIdentity().worldIdentity, "ludens:fixture-world");
  assert.equal(
    adapter.readEnvironmentIdentity().environmentRevision,
    "minecraft-env:0:idle:unknown:ludens:fixture-world"
  );

  await start(adapter, transport);
  assert.equal(adapter.readEnvironmentIdentity().dimension, "overworld");

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("a dimension change rotates the epoch without opening a connection", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport);
  await start(adapter, transport);
  const bot = transport.bots[0];

  bot.game = { dimension: "minecraft:the_nether" };
  bot.emit("game");
  assert.equal(adapter.readEnvironmentIdentity().dimension, "the_nether");
  assert.equal(adapter.readEnvironmentIdentity().sourceEpoch, 2);
  assert.equal(
    adapter.readEnvironmentIdentity().environmentRevision,
    `minecraft-env:2:ready:the_nether:${SERVER}`
  );

  // Repeated observations of the same dimension and unknown dimensions do not
  // rotate the source epoch.
  bot.emit("game");
  bot.game = { dimension: undefined };
  bot.emit("game");
  bot.game = { dimension: "minecraft:" };
  bot.emit("game");
  assert.equal(adapter.readEnvironmentIdentity().sourceEpoch, 2);
  assert.equal(transport.calls.length, 1);

  const closing = adapter.shutdown();
  bot.emit("end", "client");
  await closing;
});

test("the L4 view honors cancellation and has no production Base implementation", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport);
  const l4 = adapter.getSkillAdapterPort({ portId: "p", scopeId: "s" });

  assert.throws(
    () => adapter.getSkillAdapterPort({ portId: "", scopeId: "s" }),
    (error: unknown) => error instanceof TypeError
  );

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(l4.getEnvironment(controller.signal));

  const baseIdentity = {
    registrationId: "base:minecraft.fixture/echo@1.0.0",
    providerRegistrationRevision: "sha256:fixture",
    bindingKey: "minecraft-fixture/base/echo",
    implementationId: "minecraft.base.echo",
    implementationVersion: "1.0.0",
  };
  assert.equal(await l4.getBaseImplementation(baseIdentity), null);
  assert.equal(transport.calls.length, 0, "lookups must not open a connection");

  await adapter.shutdown();
});

test("the configured version is the fallback when the SDK has not reported one", async () => {
  const transport = createTransport("injected", { version: undefined });
  const adapter = createAdapter(transport);
  await start(adapter, transport);

  assert.deepEqual(adapter.readEnvironmentIdentity().gameVersion, GAME_VERSION);

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});
