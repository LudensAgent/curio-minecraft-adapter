/**
 * F6: `GameAdapterModule` host/lease behavior over the controlled transport.
 *
 * These cases cover the shared host, ref-counted composition leases, the
 * stable event source across reconnect, the observation stream, and the
 * explicit optional spatial surface. They do not use a real server.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createLeaseManager } from "@ludens/composition/lease";
import type { WorldObservationBatch } from "@ludens/cognitive-resources/world";

import {
  createMinecraftAdapterModule,
  minecraftAdapterModule,
  readMinecraftModuleConnection,
  type MinecraftAdapterHost,
} from "../src/module.ts";
import type { MinecraftSpatialMemory } from "../src/spatial/index.ts";
import { block, createActionTransport } from "./fixtures/action-owner.ts";
import {
  MODULE_CONNECTION,
  MODULE_IMPLEMENTATIONS,
  MODULE_WORLD,
  moduleHostInput,
} from "./fixtures/module-catalog.ts";

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("the production module declares the package identity and connection schema", () => {
  assert.equal(minecraftAdapterModule.descriptor.moduleId, "@ludens/minecraft-adapter");
  assert.equal(minecraftAdapterModule.descriptor.adapterId, "minecraft-mineflayer");
  assert.equal(minecraftAdapterModule.descriptor.gameId, "minecraft");
  assert.equal(minecraftAdapterModule.descriptor.runtimeVersion, "0.1.0");
  assert.equal(minecraftAdapterModule.packageRoot.href, new URL("../assets/", import.meta.url).href);
  const schema = minecraftAdapterModule.connectionSchema as {
    required: readonly string[];
    properties: Record<string, unknown>;
  };
  assert.deepEqual(schema.required, ["host", "port", "username", "version"]);
  assert.equal("host" in schema.properties, true);
});

test("connection input is validated once at the module boundary", () => {
  assert.deepEqual(readMinecraftModuleConnection(MODULE_CONNECTION), MODULE_CONNECTION);
  for (const invalid of [
    null,
    {},
    { ...MODULE_CONNECTION, port: 0 },
    { ...MODULE_CONNECTION, port: 65_536 },
    { ...MODULE_CONNECTION, port: "25565" },
    { ...MODULE_CONNECTION, host: "" },
    { ...MODULE_CONNECTION, extra: true },
  ]) {
    assert.throws(() => readMinecraftModuleConnection(invalid));
  }
});

test("two composition leases share one host and one connection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-leases-"));
  const transport = createActionTransport();
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
    });
    const host = await module.createHost(await moduleHostInput(directory, transport));
    const manager = createLeaseManager(host);
    const first = manager.acquire({ portId: "port-a", scopeId: "scope-a" });
    const second = manager.acquire({ portId: "port-b", scopeId: "scope-b" });

    const initialized = first.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the first bot");
    transport.bots[0]!.emit("spawn");
    await initialized;
    assert.equal(host.readHealth().state, "ready");
    assert.equal(transport.calls.length, 1);

    await second.gameAdapterPort.shutdown?.();
    assert.equal(host.readHealth().state, "ready");
    assert.equal(transport.calls.length, 1);

    await first.gameAdapterPort.shutdown?.();
    await manager.close();
    assert.equal(host.readHealth().state, "disconnected");
    assert.equal(transport.calls.length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("closing one raw lease does not close a shared host", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-raw-leases-"));
  const transport = createActionTransport();
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
    });
    const host = await module.createHost(await moduleHostInput(directory, transport));
    const first = host.openLease({ portId: "port-a", scopeId: "scope-a" });
    const second = host.openLease({ portId: "port-b", scopeId: "scope-b" });
    const initialized = first.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the first bot");
    transport.bots[0]!.emit("spawn");
    await initialized;

    await first.gameAdapterPort.shutdown?.();
    await first.gameAdapterPort.shutdown?.();
    assert.equal(host.readHealth().state, "ready");
    await second.gameAdapterPort.shutdown?.();
    assert.equal(host.readHealth().state, "disconnected");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reconnect replaces the owner but keeps the source object and advances its epoch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-reconnect-"));
  const transport = createActionTransport();
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
    });
    const host = (await module.createHost(
      await moduleHostInput(directory, transport)
    )) as MinecraftAdapterHost;
    const manager = createLeaseManager(host);
    const lease = manager.acquire({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the first bot");
    transport.bots[0]!.emit("spawn");
    await initialized;

    const source = host.eventSource?.source;
    assert.ok(source);
    const beforeEpoch = String(source.capabilities?.sourceEpoch);

    transport.bots[0]!.emit("end", "test-disconnect");
    await waitFor(
      () => host.readHealth().state === "disconnected",
      "the disconnect fact"
    );

    const reconnecting = host.reconnect();
    await waitFor(() => transport.bots.length === 2, "the replacement bot");
    transport.bots[1]!.emit("spawn");
    await reconnecting;

    assert.equal(host.eventSource?.source, source, "the source object is stable");
    assert.notEqual(String(source.capabilities?.sourceEpoch), beforeEpoch);
    assert.equal(host.readHealth().state, "ready");
    assert.equal(transport.calls.length, 2);
    assert.equal(host.hostEpoch >= 2, true);
    const environment = await host.readEnvironmentIdentity();
    assert.equal(
      environment.sourceEpoch,
      source.capabilities?.sourceEpoch
    );

    await lease.gameAdapterPort.shutdown?.();
    await manager.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the observation stream publishes a bounded batch for a subscriber", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-observations-"));
  const transport = createActionTransport();
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
    });
    const host = await module.createHost(await moduleHostInput(directory, transport));
    const manager = createLeaseManager(host);
    const lease = manager.acquire({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the first bot");
    transport.bots[0]!.emit("spawn");
    await initialized;

    const batches: WorldObservationBatch[] = [];
    const unsubscribe = host.subscribeObservations?.((batch) => {
      batches.push(batch);
    });
    assert.ok(unsubscribe);
    assert.ok(batches.length >= 1);
    assert.equal(batches[0]!.world.worldId, MODULE_WORLD.worldId);
    assert.equal(batches[0]!.world.generation, MODULE_WORLD.generation);

    const before = batches.length;
    transport.bots[0]!.emit("chat", "operator", "hello");
    await waitFor(
      () => batches.length > before,
      "an observation refresh after an event"
    );

    const beforeAction = batches.length;
    const entityPosition = transport.bots[0]!.entity.position as {
      x: number;
      y: number;
      z: number;
    };
    entityPosition.x = 12.5;
    entityPosition.y = 70;
    const lookIdentity = MODULE_IMPLEMENTATIONS.find(
      (entry) => entry.identity.bindingKey === "minecraft-mineflayer/base/look"
    )?.identity;
    assert.ok(lookIdentity);
    const lookImpl = await lease.skillAdapterPort.getBaseImplementation(
      lookIdentity
    );
    assert.ok(lookImpl);
    const lookResult = await lookImpl.invoke({
      operationId: "op-look-refresh",
      implementation: lookIdentity,
      inputs: { yaw: 1.25, pitch: -0.1 },
      reservedEffects: [],
    });
    assert.equal(lookResult.status, "completed");
    await waitFor(
      () => batches.length > beforeAction,
      "an observation refresh after a base operation"
    );
    const latest = batches.at(-1)!;
    const positionObs = latest.observations.find(
      (entry) => entry.property.name === "self.position"
    );
    assert.ok(positionObs !== undefined && "value" in positionObs);
    assert.deepEqual(positionObs.value, {
      type: "json",
      schemaId: "minecraft.vec3.v1",
      value: { x: 12.5, y: 70, z: 0.5 },
    });
    unsubscribe();

    await lease.gameAdapterPort.shutdown?.();
    await manager.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Run observations report online peers and the public chat capability", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "module-online-players-"));
  const transport = createActionTransport();
  const module = createMinecraftAdapterModule({ createBot: transport.createBot, spatial: false });
  const now = 1_700_000_000_000;
  const host = await module.createHost({
    ...(await moduleHostInput(directory, transport)),
    clock: () => now,
  });
  t.after(async () => {
    await host.shutdown();
    await rm(directory, { recursive: true, force: true });
  });

  const roster = () => host.readRunObservations?.().filter(
    (observation) => observation.id.startsWith("minecraft:online_players:")
  );
  assert.deepEqual(roster(), [], "offline");

  const lease = host.openLease({ portId: "port", scopeId: "scope" });
  const initialized = lease.gameAdapterPort.initialize?.();
  await waitFor(() => transport.bots.length === 1, "the bot");
  const bot = transport.bots[0]!;
  bot.emit("spawn");
  await initialized;

  const summaryPrefix = "Online players on server";
  const chatHint = '(public chat via skill__execute or skill__queue_next: chat.send({ message: "<text>" }))';
  for (const { label, players, summary } of [
    { label: "unavailable", players: undefined, summary: null },
    { label: "solo", players: { Ludens: {}, ludens: {} }, summary: null },
    {
      label: "solo when only spectator observer is present",
      players: { ludens: {}, Decision01: { username: "Decision01", gamemode: 3 } },
      summary: null,
    },
    {
      label: "one peer excluding spectator",
      players: {
        ludens: {},
        Decision01: { username: "Decision01", gamemode: 3 },
        Alex: { displayName: "\u00a7aOther", gamemode: 0 },
      },
      summary: `${summaryPrefix} (1, excluding self): Alex ${chatHint}`,
    },
    {
      label: "overflow after cleanup and deduplication",
      players: {
        ...Object.fromEntries([14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map(
          (number) => [`Peer${String(number).padStart(2, "0")}`, {}]
        )),
        formatted: { username: "\u00a7aPeer01" },
        duplicate: { username: "peer02" },
        self: { username: "LUDENS" },
      },
      summary: `${summaryPrefix} (14, excluding self): Peer01, Peer02, Peer03, Peer04, Peer05, Peer06, Peer07, Peer08, Peer09, Peer10, Peer11, Peer12 (+2 more) ${chatHint}`,
    },
  ]) {
    Object.assign(bot, { players });
    assert.deepEqual(roster(), summary === null ? [] : [{
      id: "minecraft:online_players:1700000000000",
      summary,
      observedAt: now,
      source: "minecraft-mineflayer",
    }], label);
  }
});

test("spatial memory reports grounded visits without landmarks and keeps the earliest retained reference", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-visited-extent-"));
  const transport = createActionTransport({ dimension: "the_nether", onGround: false });
  const module = createMinecraftAdapterModule({ createBot: transport.createBot, spatial: true });
  let now = 1_700_000_000_000;
  const host = await module.createHost({
    ...(await moduleHostInput(directory, transport)),
    clock: () => now,
  });
  const memory = () => host.readRunObservations?.().find(
    (obs) => obs.id === "minecraft:spatial_memory:the_nether"
  );
  try {
    const lease = host.openLease({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.();
    await waitFor(() => transport.bots.length === 1, "the bot");
    const bot = transport.bots[0]!;
    bot.emit("spawn");
    await initialized;
    assert.equal(memory(), undefined, "an airborne pose alone adds no visited extent");

    const north = "max 166m from (-3,65,23); farthest N 166m @(-8,67,-143)";
    for (const [label, x, y, z, grounded, expected] of [
      ["first grounded visit", -3, 65, 23, true, "0m radius from (-3,65,23)"],
      ["second grounded visit", -8, 67, -143, true, north],
      ["airborne beyond the visited extent", 150, 100, -143, false, north],
    ] as const) {
      now += 1000;
      bot.setPosition(x, y, z);
      bot.entity.onGround = grounded;
      // A new observation subscriber receives a fresh owner snapshot.
      const unsubscribe = host.subscribeObservations?.(() => {});
      unsubscribe?.();
      const observation = memory();
      assert.ok(observation, label);
      assert.ok(observation.summary.includes("visited extent:") && observation.summary.includes(expected),
        `${label}: ${observation.summary}`);
      assert.ok(observation.summary.includes('spatial.query mode="anchors"|"deepest"|"farthest"'), label);
    }
  } finally {
    await host.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("spatial is exposed only when enabled and declared supported", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-spatial-"));
  const transport = createActionTransport();
  try {
    const enabled = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: true,
    });
    const disabled = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
    });
    assert.equal(enabled.capabilities.supported.includes("spatial"), true);
    assert.equal(disabled.capabilities.supported.includes("spatial"), false);
    assert.equal(disabled.capabilities.unsupported.includes("spatial"), true);

    const spatialInput = {
      environment: {
        packageId: "ludens.minecraft.java",
        adapterId: "minecraft-mineflayer",
        gameId: "minecraft",
        worldKey: MODULE_WORLD.worldKey,
        worldId: MODULE_WORLD.worldId,
        generation: MODULE_WORLD.generation,
        environmentBindingId: "binding-1",
        sourceId: "minecraft-mineflayer",
        sourceEpoch: "1",
      },
      world: MODULE_WORLD,
      dimension: "overworld",
    };
    // Before a pose exists the window keeps its legacy absolute bounds.
    const beforePose = enabled.spatialFor?.(spatialInput);
    assert.ok(beforePose);
    if (beforePose.target.kind === "metric-window") {
      assert.deepEqual(beforePose.target.bounds.min, [-16, -64, -16]);
      assert.deepEqual(beforePose.target.bounds.max, [16, 128, 16]);
    }

    // Composition passes a nested per-Session directory that does not exist
    // yet; the host must create it before opening the spatial backend.
    const input = await moduleHostInput(directory, transport);
    const nested = join(directory, "adapters", "minecraft", "session-1");
    const host = await enabled.createHost({ ...input, dataDir: nested });
    assert.ok(host.spatialFacts);
    const manager = createLeaseManager(host);
    const lease = manager.acquire({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the first bot");
    transport.bots[0]!.emit("spawn");
    await initialized;
    assert.equal(host.readHealth().state, "ready");
    // A later identity read seeds the relative window from the observed feet.
    const identity = await host.readEnvironmentIdentity();
    const feet = transport.bots[0]!.entity.position as {
      x: number;
      y: number;
      z: number;
    };
    const centeredInput = {
      ...spatialInput,
      environment: {
        ...spatialInput.environment,
        sourceEpoch: identity.sourceEpoch,
      },
    };
    const centered = enabled.spatialFor?.(centeredInput);
    assert.ok(centered);
    if (centered.target.kind === "metric-window") {
      assert.deepEqual(centered.target.bounds.min, [
        Math.floor(feet.x - 16),
        Math.floor(feet.y - 24),
        Math.floor(feet.z - 16),
      ]);
      assert.deepEqual(centered.target.bounds.max, [
        Math.ceil(feet.x + 16),
        Math.ceil(feet.y + 24),
        Math.ceil(feet.z + 16),
      ]);
    }
    // Another Session (a different trusted source epoch) must not inherit
    // this host's feet.
    const otherSession = enabled.spatialFor?.({
      ...centeredInput,
      environment: { ...centeredInput.environment, sourceEpoch: "other" },
    });
    assert.ok(otherSession);
    if (otherSession.target.kind === "metric-window") {
      assert.deepEqual(otherSession.target.bounds.min, [-16, -64, -16]);
      assert.deepEqual(otherSession.target.bounds.max, [16, 128, 16]);
    }
    // Numeric spatialSourceEpoch also resolves the same live feet anchor.
    assert.ok(identity.spatialSourceEpoch);
    const numericCentered = enabled.spatialFor?.({
      ...spatialInput,
      environment: {
        ...spatialInput.environment,
        sourceEpoch: identity.spatialSourceEpoch,
      },
    });
    assert.ok(numericCentered);
    if (numericCentered.target.kind === "metric-window") {
      assert.deepEqual(numericCentered.target.bounds.min, [
        Math.floor(feet.x - 16),
        Math.floor(feet.y - 24),
        Math.floor(feet.z - 16),
      ]);
      assert.deepEqual(numericCentered.target.bounds.max, [
        Math.ceil(feet.x + 16),
        Math.ceil(feet.y + 24),
        Math.ceil(feet.z + 16),
      ]);
    }
    await lease.gameAdapterPort.shutdown?.();
    await manager.close();
    assert.equal(host.readHealth().state, "disconnected");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("owner events reach host subscribers and drive health", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-events-"));
  const transport = createActionTransport();
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
    });
    const host = await module.createHost(await moduleHostInput(directory, transport));
    const manager = createLeaseManager(host);
    const lease = manager.acquire({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the first bot");
    transport.bots[0]!.emit("spawn");
    await initialized;

    const seen: unknown[] = [];
    const unsubscribe = await host.eventSource!.source.subscribe((raw) => {
      seen.push(raw);
    });
    transport.bots[0]!.emit("chat", "operator", "hello");
    await waitFor(() => seen.length >= 1, "a live fact");
    const advertised = host.eventSource!.source.capabilities?.sourceEpoch;
    const normalized = host.eventSource!.createNormalizer("session-x").normalize(
      seen[0]
    );
    assert.ok(normalized);
    const signal = Array.isArray(normalized) ? normalized[0]! : normalized;
    assert.equal(signal.sourceEpoch, advertised);
    assert.equal(
      (await host.readEnvironmentIdentity()).sourceEpoch,
      advertised
    );

    transport.bots[0]!.emit("end", "test");
    await waitFor(
      () => host.readHealth().state === "disconnected",
      "the disconnect fact"
    );
    unsubscribe();
    await lease.gameAdapterPort.shutdown?.();
    await manager.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an initialize failure marks the host failed and is rethrown", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-failed-"));
  const transport = createActionTransport();
  try {
    const module = createMinecraftAdapterModule({
      createBot() {
        throw new Error("transport refused");
      },
      spatial: false,
      initializeTimeoutMs: 100,
    });
    const host = await module.createHost(await moduleHostInput(directory, transport));
    const lease = host.openLease({ portId: "port", scopeId: "scope" });
    await assert.rejects(
      lease.gameAdapterPort.initialize?.() ?? Promise.resolve()
    );
    assert.equal(host.readHealth().state, "failed");
    await host.shutdown();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a closed host reopens on the next lease", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-reopen-"));
  const transport = createActionTransport();
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
    });
    const host = await module.createHost(await moduleHostInput(directory, transport));
    const manager = createLeaseManager(host);
    const first = manager.acquire({ portId: "port", scopeId: "scope" });
    const initialized = first.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the first bot");
    transport.bots[0]!.emit("spawn");
    await initialized;
    await first.gameAdapterPort.shutdown?.();
    await manager.close();
    assert.equal(host.readHealth().state, "disconnected");

    const reopened = host.openLease({ portId: "port", scopeId: "scope" });
    const initializing = reopened.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 2, "the replacement bot");
    transport.bots[1]!.emit("spawn");
    await initializing;
    assert.equal(host.readHealth().state, "ready");
    await reopened.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an unknown trusted binding fails host creation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-catalog-"));
  const transport = createActionTransport();
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
    });
    const input = await moduleHostInput(directory, transport);
    await assert.rejects(
      module.createHost({
        ...input,
        baseImplementations: {
          entries: [
            {
              identity: {
                registrationId: "registration:unknown",
                providerRegistrationRevision: "revision-1",
                bindingKey: "minecraft-mineflayer/base/unknown",
                implementationId: "minecraft.base.unknown",
                implementationVersion: "1.0.0",
              },
              async invoke() {
                throw new Error("unused");
              },
            },
          ],
        },
      }),
      /no builtin template/
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("module options reach the durable operation ledger", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-options-"));
  const transport = createActionTransport();
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
      progressHistoryLimit: 4,
      maxProgressSummaryBytes: 128,
      containerFactStaleMs: 1_000,
      closeTimeoutMs: 2_000,
    });
    const host = await module.createHost(await moduleHostInput(directory, transport));
    const manager = createLeaseManager(host);
    const lease = manager.acquire({ portId: "port", scopeId: "scope" });
    const beforeConnect = await host.readEnvironmentIdentity();
    assert.equal(
      "dimension" in beforeConnect,
      false,
      "missing evidence must not be fabricated as a dimension"
    );
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the first bot");
    transport.bots[0]!.emit("spawn");
    await initialized;
    const environment = await host.readEnvironmentIdentity();
    assert.equal(environment.adapterId, "minecraft-mineflayer");
    assert.equal(environment.gameId, "minecraft");
    assert.equal(environment.world.worldId, MODULE_WORLD.worldId);
    assert.equal(typeof environment.sourceEpoch, "string");
    assert.equal(
      environment.dimension,
      "overworld",
      "a connected host reports the observed dimension for spatial binding"
    );
    assert.deepEqual(environment.stateSnapshot, {
      selfSubject: { kind: "object", id: "minecraft:player" },
      fields: {
        position: "self.position",
        dimension: "environment.dimension",
        health: "self.health",
        food: "self.food",
        held: "self.held_item_summary",
        inventory: "inventory.summary",
        nearby: "nearby.summary",
        status: "self.status_summary",
      },
    });
    await lease.gameAdapterPort.shutdown?.();
    await manager.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("hurt and health bursts schedule throttled light snapshots without microtask 3D block scans", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-hurt-throttle-"));
  const transport = createActionTransport();
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
    });
    const host = await module.createHost(await moduleHostInput(directory, transport));
    const manager = createLeaseManager(host);
    const lease = manager.acquire({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the first bot");
    const bot = transport.bots[0]!;
    bot.emit("spawn");
    await initialized;

    let blockAtCalls = 0;
    const originalBlockAt = bot.blockAt.bind(bot);
    bot.blockAt = (position: { x: number; y: number; z: number }) => {
      blockAtCalls += 1;
      return originalBlockAt(position);
    };

    const batches: WorldObservationBatch[] = [];
    const unsubscribe = host.subscribeObservations?.((batch) => {
      batches.push(batch);
    });
    assert.ok(unsubscribe);
    const batchesBefore = batches.length;
    blockAtCalls = 0;

    // Emit a burst of hurt + health ticks as occurs during combat knockback.
    bot.health = 16;
    bot.emit("entityHurt", bot.entity);
    for (let i = 0; i < 6; i += 1) {
      bot.health = 16 + i * 0.5;
      bot.emit("health");
    }

    // Must not run synchronously or in a microtask before the event loop ticks.
    await Promise.resolve();
    assert.equal(blockAtCalls, 0, "no synchronous/microtask 3D scan on hurt/health");

    await waitFor(
      () => batches.length > batchesBefore,
      "coalesced light snapshot after hurt burst"
    );
    // Light snapshots skip the 17x17x9 notable-block scan (thousands of blockAt calls).
    assert.ok(
      blockAtCalls < 50,
      `expected light snapshot without 3D notable-block scan, saw ${blockAtCalls} blockAt calls`
    );

    // A full snapshot requested within the 500ms throttle window defers rather
    // than dropping its full notable-block scan.
    blockAtCalls = 0;
    const lookIdentity = MODULE_IMPLEMENTATIONS.find(
      (entry) => entry.identity.bindingKey === "minecraft-mineflayer/base/look"
    )?.identity;
    assert.ok(lookIdentity);
    const lookImpl = await lease.skillAdapterPort.getBaseImplementation(
      lookIdentity
    );
    assert.ok(lookImpl);
    const lookResult = await lookImpl.invoke({
      operationId: "op-look-deferred-full",
      implementation: lookIdentity,
      inputs: { yaw: 0.5, pitch: 0 },
      reservedEffects: [],
    });
    assert.equal(lookResult.status, "completed");
    await waitFor(
      () => blockAtCalls >= 500,
      "deferred full notable-block snapshot after action completion"
    );

    unsubscribe();
    await lease.gameAdapterPort.shutdown?.();
    await manager.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("publishSnapshot delta-filters unchanged observations, emits online_state heartbeat on idle refresh, and re-emits cleared-then-refilled slots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-delta-obs-"));
  const transport = createActionTransport({
    items: [{ name: "cobblestone", count: 8, slot: 36 }],
  });
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
    });
    const host = await module.createHost(await moduleHostInput(directory, transport));
    const manager = createLeaseManager(host);
    const lease = manager.acquire({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the first bot");
    const bot = transport.bots[0]!;
    bot.emit("spawn");
    await initialized;

    const batches: WorldObservationBatch[] = [];
    const unsubscribe = host.subscribeObservations?.((batch) => {
      batches.push(batch);
    });
    assert.ok(unsubscribe);
    const baselineProps = new Set(
      batches.flatMap((batch) => batch.observations.map((obs) => obs.property.name))
    );
    assert.equal(baselineProps.has("environment.game_version"), true);
    assert.equal(baselineProps.has("environment.game_version_source"), true);
    assert.equal(baselineProps.has("self.position"), true);
    assert.equal(baselineProps.has("inventory.slot.36"), true);
    for (const ephemeral of [
      "entity.distance",
      "entity.position",
      "world.support_block",
      "world.body_cell_block",
      "block.name",
      "view.target_block",
      "view.target_block_state",
    ]) {
      assert.equal(
        baselineProps.has(ephemeral),
        false,
        `ephemeral property ${ephemeral} should not be persisted to WorldModel`
      );
    }

    // 1. Idle refresh (chat with no state change) emits only the 1-row online_state heartbeat.
    const beforeIdle = batches.length;
    bot.emit("chat", "operator", "ping");
    await waitFor(() => batches.length > beforeIdle, "idle heartbeat batch");
    const idleObs = batches.slice(beforeIdle).flatMap((batch) => batch.observations);
    assert.deepEqual(
      idleObs.map((obs) => obs.property.name),
      ["environment.online_state"]
    );

    // 2. Position change emits changed position facts but omits static unchanged facts.
    const beforeMove = batches.length;
    const entityPosition = bot.entity.position as { x: number; y: number; z: number };
    entityPosition.x = 14.5;
    bot.emit("chat", "operator", "moved");
    await waitFor(() => batches.length > beforeMove, "position delta batch");
    const moveProps = new Set(
      batches.slice(beforeMove).flatMap((batch) => batch.observations.map((obs) => obs.property.name))
    );
    assert.equal(moveProps.has("self.position"), true);
    assert.equal(moveProps.has("environment.game_version"), false);
    assert.equal(moveProps.has("environment.game_version_source"), false);
    assert.equal(moveProps.has("inventory.slot.36"), false);

    // 3. Clearing an inventory slot and later refilling it with the identical item re-emits it.
    const originalSlot36 = bot.inventory.slots[36];
    assert.ok(originalSlot36);
    const beforeEmpty = batches.length;
    bot.inventory.slots[36] = null;
    bot.emit("chat", "operator", "emptied");
    await waitFor(() => batches.length > beforeEmpty, "slot emptied batch");

    const beforeRefill = batches.length;
    bot.inventory.slots[36] = { ...originalSlot36 };
    bot.emit("chat", "operator", "refilled");
    await waitFor(() => batches.length > beforeRefill, "slot refilled batch");
    const refillProps = new Set(
      batches.slice(beforeRefill).flatMap((batch) => batch.observations.map((obs) => obs.property.name))
    );
    assert.equal(refillProps.has("inventory.slot.36"), true);

    unsubscribe();
    await lease.gameAdapterPort.shutdown?.();
    await manager.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("host ingests immediate zero-xray corridor into spatial memory and checkpoints periodically to disk", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-spatial-corridor-"));
  const blocks = [
    // Standing at (0,40,0) inside a 1x2 mine tunnel heading east to (1,40,0) with step down at (1,39,0)
    block("stone", { x: 0, y: 39, z: 0 }),
    block("air", { x: 0, y: 40, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 0, y: 41, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("stone", { x: 0, y: 42, z: 0 }),
    block("stone", { x: 0, y: 40, z: -1 }),
    block("stone", { x: 0, y: 41, z: -1 }),
    block("stone", { x: 0, y: 40, z: 1 }),
    block("stone", { x: 0, y: 41, z: 1 }),
    block("stone", { x: -1, y: 40, z: 0 }),
    block("stone", { x: -1, y: 41, z: 0 }),
    // Open east step with visible floor cell (1,39,0)
    block("air", { x: 1, y: 40, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 1, y: 41, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("cobblestone", { x: 1, y: 39, z: 0 }),
    // Buried ore behind the solid north wall must NOT be sampled
    block("diamond_ore", { x: 0, y: 39, z: -1 }),
  ];
  const transport = createActionTransport({
    blocks,
    position: { x: 0.5, y: 40, z: 0.5 },
  });
  let lease: ReturnType<ReturnType<typeof createLeaseManager>["acquire"]> | null = null;
  let manager: ReturnType<typeof createLeaseManager> | null = null;
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatialCheckpointIntervalMs: 40,
    });
    const host = await module.createHost(await moduleHostInput(directory, transport));
    manager = createLeaseManager(host);
    lease = manager.acquire({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the first bot");
    transport.bots[0]!.emit("spawn");
    await initialized;

    const spatial = host.spatialFacts as MinecraftSpatialMemory | undefined;
    assert.ok(spatial);
    await waitFor(
      () =>
        spatial.readDiagnostics().lastCheckpointId !== null &&
        !spatial.readDiagnostics().pendingChanges,
      "periodic spatial checkpoint flushed to sqlite"
    );

    const identity = host.readSpatialIdentity?.("overworld");
    assert.ok(identity);
    const corridorRead = await spatial.readWindow(
      {
        scope: identity.scope,
        target: {
          kind: "metric-window",
          bounds: {
            kind: "bounds-3d",
            frameRef: identity.scope.frameRef,
            min: [0, 39, -1],
            max: [1, 42, 0],
          },
        },
        fields: ["occupancy", "material"],
        limits: {
          maxElements: 100,
          maxPartitions: 10,
          maxSnapshotBytes: 1_000_000,
          maxResultBytes: 1_000_000,
          timeoutMs: 5_000,
        },
      },
      {
        scope: { type: "world", worldId: MODULE_WORLD.worldId },
        spatialScope: identity.scope,
      }
    );
    const cellMap = new Map(
      corridorRead.snapshot.elements.map((el) => [el.coordinates.join(","), el])
    );
    assert.equal(cellMap.get("0,41,0")?.state, "empty", "head air cell should be observed");
    assert.equal(cellMap.get("0,42,0")?.state, "occupied", "ceiling cell should be observed");
    assert.equal(cellMap.get("1,40,0")?.state, "empty", "east tunnel air should be observed");
    assert.equal(cellMap.get("1,39,0")?.state, "occupied", "visible east step floor should be observed");
    assert.equal(
      cellMap.get("0,39,-1"),
      undefined,
      "cell buried behind opaque north wall must stay unobserved (zero x-ray)"
    );
  } finally {
    await lease?.gameAdapterPort.shutdown?.();
    await manager?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("persisted container ledger facts are published to observation subscribers after startup and reconnect", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-container-sync-"));
  const persistedLedger = {
    version: 1,
    entries: [
      {
        worldIdentity: MODULE_WORLD.worldId,
        worldGeneration: MODULE_WORLD.generation,
        dimension: "overworld",
        sourceEpoch: 0,
        position: { x: 2, y: 64, z: 0 },
        blockName: "chest",
        observedAt: 1_699_999_000_000,
        stale: false,
        confirmedEmpty: false,
        slots: [
          {
            namespace: "window",
            slot: 0,
            item: {
              name: "cobblestone",
              count: 57,
              type: 4,
              metadata: null,
              nbtHash: null,
              durabilityUsed: null,
              maxDurability: null,
              customName: null,
              enchants: null,
              slot: 0,
            },
          },
        ],
      },
    ],
  };
  await writeFile(
    join(directory, "container-ledger.json"),
    JSON.stringify(persistedLedger),
    "utf8"
  );
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    onGround: true,
    blocks: [block("chest", { x: 2, y: 64, z: 0 })],
  });
  let manager: ReturnType<typeof createLeaseManager> | undefined;
  let lease: ReturnType<ReturnType<typeof createLeaseManager>["acquire"]> | undefined;
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
    });
    const host = (await module.createHost(
      await moduleHostInput(directory, transport)
    )) as MinecraftAdapterHost;
    manager = createLeaseManager(host);
    lease = manager.acquire({ portId: "port", scopeId: "scope" });

    // Initialize runs publishSnapshot() before any observation subscriber attaches.
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the first bot");
    transport.bots[0]!.emit("spawn");
    await initialized;

    const firstSubscriberBatches: WorldObservationBatch[] = [];
    const unsubscribeFirst = host.subscribeObservations?.((batch) => {
      firstSubscriberBatches.push(batch);
    });
    assert.ok(unsubscribeFirst);
    const firstContainerObs = firstSubscriberBatches
      .flatMap((batch) => batch.observations)
      .find(
        (obs) =>
          obs.kind === "assertion" &&
          obs.property.namespace === "minecraft" &&
          obs.property.name === "container.contents"
      );
    assert.ok(
      firstContainerObs !== undefined && "value" in firstContainerObs,
      "persisted container ledger facts must still be published when subscribeObservations attaches after initialize"
    );
    assert.deepEqual(
      (firstContainerObs.value as { value?: { items?: Record<string, number> } }).value?.items,
      { cobblestone: 57 }
    );

    // A later subscriber must also receive the baseline container ledger facts.
    const secondSubscriberBatches: WorldObservationBatch[] = [];
    const unsubscribeSecond = host.subscribeObservations?.((batch) => {
      secondSubscriberBatches.push(batch);
    });
    assert.ok(unsubscribeSecond);
    const secondContainerObs = secondSubscriberBatches
      .flatMap((batch) => batch.observations)
      .find(
        (obs) =>
          obs.kind === "assertion" &&
          obs.property.namespace === "minecraft" &&
          obs.property.name === "container.contents"
      );
    assert.ok(
      secondContainerObs !== undefined,
      "newly attached subscriber must receive baseline container.contents facts"
    );

    // Reconnect clears dedupe caches and re-publishes container facts to active subscribers.
    const countBeforeReconnect = firstSubscriberBatches.length;
    const reconnecting = host.reconnect();
    await waitFor(() => transport.bots.length === 2, "the replacement bot");
    transport.bots[1]!.emit("spawn");
    await reconnecting;
    const postReconnectContainerObs = firstSubscriberBatches
      .slice(countBeforeReconnect)
      .flatMap((batch) => batch.observations)
      .find(
        (obs) =>
          obs.kind === "assertion" &&
          obs.property.namespace === "minecraft" &&
          obs.property.name === "container.contents"
      );
    assert.ok(
      postReconnectContainerObs !== undefined,
      "reconnect must re-publish container.contents facts to active subscribers"
    );

    unsubscribeFirst();
    unsubscribeSecond();
  } finally {
    await lease?.gameAdapterPort.shutdown?.();
    await manager?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("INC-047: host enriches player.hurt, player.health_changed, and player.death from MC 1.20.1 damage_event packets", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-damage-event-"));
  const transport = createActionTransport();
  let lease: ReturnType<ReturnType<typeof createLeaseManager>["acquire"]> | null = null;
  let manager: ReturnType<typeof createLeaseManager> | null = null;
  let nowMs = 1_000_000;
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
      now: () => nowMs,
    });
    const host = (await module.createHost({
      ...(await moduleHostInput(directory, transport)),
      clock: () => nowMs,
    })) as MinecraftAdapterHost;
    manager = createLeaseManager(host);
    lease = manager.acquire({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the bot");
    const bot = transport.bots[0]! as unknown as {
      emit: (event: string, ...args: unknown[]) => void;
      entity: { id: number };
      entities: Record<string, { id: number; name: string; type: string }>;
      health: number;
      _client: { emit: (event: string, ...args: unknown[]) => void };
    };
    const normalizer = host.eventSource!.createNormalizer("ses-damage-test");
    const summaries: string[] = [];
    const unsubscribe = await host.eventSource!.source.subscribe((raw) => {
      const normalized = normalizer.normalize(raw);
      if (normalized !== null && !Array.isArray(normalized)) {
        summaries.push(normalized.summary);
      }
    });

    // Simulate MC 1.20.1 login packet carrying minecraft:damage_type registry.
    bot._client.emit("login", {
      dimensionCodec: {
        value: {
          "minecraft:damage_type": {
            value: {
              value: {
                value: [
                  { id: { value: 5 }, name: { value: "minecraft:drown" } },
                  { id: { value: 8 }, name: { value: "minecraft:fall" } },
                  { id: { value: 0 }, name: { value: "minecraft:arrow" } },
                ],
              },
            },
          },
        },
      },
    });
    bot.health = 20;
    bot.emit("spawn");
    await initialized;

    // 1. Environmental fall damage: damage_event has sourceTypeId=8, sourceCauseId=0.
    bot._client.emit("damage_event", {
      entityId: bot.entity.id,
      sourceTypeId: 8,
      sourceCauseId: 0,
      sourceDirectId: 0,
    });
    bot.health = 14;
    bot.emit("entityHurt", bot.entity, undefined);
    bot.emit("health");

    // 2. Skeleton arrow damage: sourceTypeId=0, cause=skeleton(id=77), direct=arrow(id=88).
    bot.entities["77"] = { id: 77, name: "skeleton", type: "hostile" };
    bot.entities["88"] = { id: 88, name: "arrow", type: "projectile" };
    bot._client.emit("damage_event", {
      entityId: bot.entity.id,
      sourceTypeId: 0,
      sourceCauseId: 78,
      sourceDirectId: 89,
    });
    bot.health = 10;
    bot.emit("entityHurt", bot.entity, bot.entities["77"]);
    bot.emit("health");

    // 3. Environmental drown death: sourceTypeId=5, sourceCauseId=0 -> overrides stale skeleton lastHurtSource.
    bot._client.emit("damage_event", {
      entityId: bot.entity.id,
      sourceTypeId: 5,
      sourceCauseId: 0,
      sourceDirectId: 0,
    });
    bot.health = 0;
    bot.emit("death");

    assert.ok(
      summaries.some((s) => s.includes("player was hurt by fall (environmental, no attacker)")),
      JSON.stringify(summaries)
    );
    assert.ok(
      summaries.some((s) => s.includes("player health changed from 20 to 14 (by fall (environmental, no attacker))")),
      JSON.stringify(summaries)
    );
    assert.ok(
      summaries.some((s) => s.includes("player was hurt by skeleton (id=77) via arrow [cause=arrow]")),
      JSON.stringify(summaries)
    );
    assert.ok(
      summaries.some((s) => s.includes("last_hurt_by=drown (environmental)")),
      JSON.stringify(summaries)
    );

    // 4. Respawn clears cached damage context so a subsequent hurt without damage_event does not inherit drown.
    bot.emit("respawn");
    bot.health = 18;
    bot.emit("entityHurt", bot.entity, undefined);
    assert.equal(summaries.at(-1), "player was hurt; health is 18");

    // 5. TTL expiry (>1500ms) prevents stale damage_event from tagging a later unrelated hurt.
    bot._client.emit("damage_event", {
      entityId: bot.entity.id,
      sourceTypeId: 8,
      sourceCauseId: 0,
      sourceDirectId: 0,
    });
    nowMs += 2_000;
    bot.health = 16;
    bot.emit("entityHurt", bot.entity, undefined);
    assert.equal(summaries.at(-1), "player was hurt; health is 16");

    unsubscribe();
  } finally {
    await lease?.gameAdapterPort.shutdown?.();
    await manager?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("host deduplicates periodic checkpoint error logs and still logs close checkpoint failures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "module-checkpoint-errors-"));
  const transport = createActionTransport({
    blocks: [
      block("stone", { x: 0, y: 39, z: 0 }),
      block("air", { x: 0, y: 40, z: 0 }, { boundingBox: "empty", diggable: false }),
      block("air", { x: 0, y: 41, z: 0 }, { boundingBox: "empty", diggable: false }),
    ],
    position: { x: 0.5, y: 40, z: 0.5 },
  });
  const loggedErrors: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args.map(String).join(" "));
  };
  let lease: ReturnType<ReturnType<typeof createLeaseManager>["acquire"]> | null = null;
  let manager: ReturnType<typeof createLeaseManager> | null = null;
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatialCheckpointIntervalMs: 25,
      spatialSnapshotLimits: { maxBytes: 128 },
    });
    const host = await module.createHost(await moduleHostInput(directory, transport));
    manager = createLeaseManager(host);
    lease = manager.acquire({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "the first bot");
    transport.bots[0]!.emit("spawn");
    await initialized;

    await waitFor(
      () => loggedErrors.some((line) => line.startsWith("[minecraft-spatial] periodic checkpoint failed:")),
      "periodic checkpoint error logged"
    );
    // Let at least two more timer intervals elapse; identical periodic errors must stay deduplicated.
    await new Promise((resolve) => setTimeout(resolve, 80));
    const periodicLogs = loggedErrors.filter((line) =>
      line.startsWith("[minecraft-spatial] periodic checkpoint failed:")
    );
    assert.equal(periodicLogs.length, 1, JSON.stringify(loggedErrors));

    await lease.gameAdapterPort.shutdown?.();
    lease = null;
    await manager.close();
    manager = null;

    const closeLogs = loggedErrors.filter((line) =>
      line.startsWith("[minecraft-spatial] close checkpoint failed:")
    );
    assert.equal(closeLogs.length, 1, JSON.stringify(loggedErrors));
  } finally {
    console.error = originalConsoleError;
    await lease?.gameAdapterPort.shutdown?.();
    await manager?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
