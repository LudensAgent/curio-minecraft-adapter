/**
 * Read-only Mineflayer observer seam tests (`onBotLifecycle`,
 * `observerBridgeFactory`, Session connection observer config, and
 * `findSafeSurfaceSpot`).
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createLeaseManager } from "@ludensagent/composition/lease";

import {
  createMinecraftAdapterModule,
  readMinecraftModuleConnection,
  type MinecraftAdapterHost,
  type MinecraftHostBotLifecycleEvent,
} from "../src/module.ts";
import {
  createCurioObserverMineflayerBridgeFactory,
  findSafeSurfaceSpot,
  isLoopbackHost,
  type MinecraftBotLifecycleEvent,
} from "../src/observer.ts";
import { createActionTransport } from "./fixtures/action-owner.ts";
import { MODULE_CONNECTION, moduleHostInput } from "./fixtures/module-catalog.ts";

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("validates optional per-Session observer connection fields and enforces loopback host", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);

  const parsed = readMinecraftModuleConnection({
    ...MODULE_CONNECTION,
    observerEnabled: true,
    observerHost: "127.0.0.1",
    observerPort: 3002,
  });
  assert.deepEqual(parsed, {
    ...MODULE_CONNECTION,
    observerEnabled: true,
    observerHost: "127.0.0.1",
    observerPort: 3002,
  });

  for (const invalid of [
    { ...MODULE_CONNECTION, observerEnabled: "yes" },
    { ...MODULE_CONNECTION, observerHost: "0.0.0.0" },
    { ...MODULE_CONNECTION, observerHost: "" },
    { ...MODULE_CONNECTION, observerPort: 0 },
    { ...MODULE_CONNECTION, observerPort: 70_000 },
    { ...MODULE_CONNECTION, observerPort: "3002" },
  ]) {
    assert.throws(() => readMinecraftModuleConnection(invalid));
  }
});

test("does not invoke observer hooks or bridge factory when Session observerEnabled is false/omitted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mc-observer-off-"));
  const transport = createActionTransport();
  let hookCalls = 0;
  let factoryCalls = 0;
  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
      onBotLifecycle: () => {
        hookCalls += 1;
      },
      observerBridgeFactory: () => {
        factoryCalls += 1;
        return { onBotLifecycle: () => undefined, close: () => undefined };
      },
    });
    const host = (await module.createHost(
      await moduleHostInput(directory, transport)
    )) as MinecraftAdapterHost;
    assert.deepEqual(host.readObserverConfig(), {
      enabled: false,
      host: "127.0.0.1",
    });

    const manager = createLeaseManager(host);
    const lease = manager.acquire({ portId: "p", scopeId: "s" });
    const init = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "bot created");
    transport.bots[0]!.emit("spawn");
    await init;
    await lease.gameAdapterPort.shutdown?.();
    await manager.close();

    assert.equal(hookCalls, 0);
    assert.equal(factoryCalls, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("attaches before spawn, re-attaches across reconnect, closes bridge on shutdown, and swallows observer errors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mc-observer-on-"));
  const transport = createActionTransport();
  const hostEvents: MinecraftHostBotLifecycleEvent[] = [];
  const bridgeEvents: MinecraftBotLifecycleEvent[] = [];
  let bridgeClosed = 0;
  let sawSpawnFromObserver = false;
  let bridgeObserverConfig: unknown = null;

  try {
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
      onBotLifecycle: (event) => {
        hostEvents.push(event);
        // Throwing in observer hook must never disrupt adapter lifecycle.
        throw new Error("observer hook error");
      },
      observerBridgeFactory: (context) => {
        bridgeObserverConfig = context.observer;
        return {
          onBotLifecycle(event) {
            bridgeEvents.push(event);
            if (event.kind === "attached") {
              (
                event.bot as { on(name: string, fn: () => void): void }
              ).on("spawn", () => {
                sawSpawnFromObserver = true;
              });
            }
          },
          close() {
            bridgeClosed += 1;
          },
        };
      },
    });
    const baseInput = await moduleHostInput(directory, transport);
    const host = (await module.createHost({
      ...baseInput,
      connection: {
        ...MODULE_CONNECTION,
        observerEnabled: true,
        observerHost: "localhost",
        observerPort: 3002,
      },
    })) as MinecraftAdapterHost;

    assert.deepEqual(host.readObserverConfig(), {
      enabled: true,
      host: "localhost",
      port: 3002,
    });

    const manager = createLeaseManager(host);
    const lease = manager.acquire({ portId: "p", scopeId: "s" });
    const init = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => transport.bots.length === 1, "first bot");
    // Attached must already have fired BEFORE spawn so CurioObserver sees spawn.
    assert.equal(bridgeEvents.length, 1);
    assert.equal(bridgeEvents[0]!.kind, "attached");
    assert.equal(bridgeEvents[0]!.bot, transport.bots[0]);
    transport.bots[0]!.emit("spawn");
    await init;
    assert.equal(sawSpawnFromObserver, true);
    assert.deepEqual(bridgeObserverConfig, {
      enabled: true,
      host: "localhost",
      port: 3002,
    });

    // Reconnect: detaches old bot, attaches replacement bot.
    const reconnecting = host.reconnect();
    await waitFor(() => transport.bots.length === 2, "second bot");
    transport.bots[1]!.emit("spawn");
    await reconnecting;

    assert.deepEqual(
      bridgeEvents.map((e) => e.kind),
      ["attached", "ready", "detached", "attached", "ready"]
    );
    assert.equal(bridgeEvents[2]!.bot, transport.bots[0]);
    assert.equal(bridgeEvents[3]!.bot, transport.bots[1]);

    await lease.gameAdapterPort.shutdown?.();
    await manager.close();

    assert.deepEqual(
      bridgeEvents.map((e) => e.kind),
      ["attached", "ready", "detached", "attached", "ready", "detached"]
    );
    assert.equal(hostEvents.length, 6);
    assert.equal(bridgeClosed, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("createCurioObserverMineflayerBridgeFactory installs on ready, serves stream/health/surface-spot, and disposes cleanly", async () => {
  const installedBots: unknown[] = [];
  let disposedCount = 0;
  const factory = createCurioObserverMineflayerBridgeFactory(
    {
      installMineflayerObserver(bot) {
        installedBots.push(bot);
        return {
          handler(request, response) {
            if (request.url !== "/api/observer/stream") return false;
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end("event: hello\ndata: {\"protocol\":1}\n\n");
            return true;
          },
          dispose() {
            disposedCount += 1;
          },
        };
      },
    },
    { defaultPort: 0 }
  );

  const bridge = await factory({
    observer: { enabled: true, host: "127.0.0.1", port: 0 },
    connection: MODULE_CONNECTION,
    worldIdentity: { worldKey: "w1", worldId: "w1", generation: "g1" },
    dataDir: "/tmp/mc",
  });
  assert.ok(bridge.address !== undefined && bridge.address.port > 0);
  const baseUrl = `http://${bridge.address.host}:${bridge.address.port}`;

  try {
    // Before ready: /api/observer/stream returns 503 observer_not_ready
    const notReadyStream = await fetch(`${baseUrl}/api/observer/stream`);
    assert.equal(notReadyStream.status, 503);

    const fakeBot = {
      username: "Curio",
      entity: { position: { x: 0.5, y: 64, z: 0.5 } },
      game: { dimension: "minecraft:overworld" },
      blockAt: ({ y }: { x: number; y: number; z: number }) =>
        y === 63 ? { name: "grass_block" } : { name: "air" },
    };
    const meta = {
      bot: fakeBot,
      connection: MODULE_CONNECTION,
      ownerId: "o1",
      sourceEpoch: 1,
    };
    bridge.onBotLifecycle({ kind: "attached", ...meta });
    assert.equal(installedBots.length, 0);

    bridge.onBotLifecycle({ kind: "ready", ...meta });
    assert.equal(installedBots.length, 1);
    assert.strictEqual(installedBots[0], fakeBot);

    const healthRes = await fetch(`${baseUrl}/api/observer/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), {
      ok: true,
      attached: true,
      ready: true,
    });

    const streamRes = await fetch(`${baseUrl}/api/observer/stream`);
    assert.equal(streamRes.status, 200);
    assert.match(await streamRes.text(), /event: hello/);

    const spotRes = await fetch(`${baseUrl}/api/observer/surface-spot?maxRadius=2`);
    assert.equal(spotRes.status, 200);
    const spotBody = (await spotRes.json()) as {
      x?: number;
      y?: number;
      z?: number;
      dist?: number;
      distance?: number;
      dimension?: string;
      spot: { y: number; dimension: string } | null;
    };
    assert.equal(spotBody.y, 64);
    assert.equal(spotBody.dimension, "overworld");
    assert.equal(typeof spotBody.dist, "number");
    assert.equal(spotBody.spot?.y, 64);
    assert.equal(spotBody.spot?.dimension, "overworld");
    const defaultSpotRes = await fetch(`${baseUrl}/api/observer/surface-spot`);
    assert.equal(defaultSpotRes.status, 200);

    bridge.onBotLifecycle({ kind: "detached", ...meta });
    assert.equal(disposedCount, 1);
    const noSpotRes = await fetch(`${baseUrl}/api/observer/surface-spot`);
    assert.equal(noSpotRes.status, 200);
    assert.deepEqual(await noSpotRes.json(), { spot: null });

    // Non-GET methods and unknown paths return 405 / 404.
    const postHealth = await fetch(`${baseUrl}/api/observer/health`, {
      method: "POST",
    });
    assert.equal(postHealth.status, 405);
    const postSpot = await fetch(`${baseUrl}/api/observer/surface-spot`, {
      method: "POST",
    });
    assert.equal(postSpot.status, 405);
    const missing = await fetch(`${baseUrl}/api/observer/does-not-exist`);
    assert.equal(missing.status, 404);
  } finally {
    await bridge.close();
    // Double close and post-close lifecycle events are safe no-ops.
    await bridge.close();
    bridge.onBotLifecycle({
      kind: "attached",
      bot: {},
      connection: MODULE_CONNECTION,
      ownerId: "o1",
      sourceEpoch: 2,
    });
  }
});

test("createCurioObserverMineflayerBridgeFactory isolates install/dispose errors and forwards options", async () => {
  const errors: unknown[] = [];
  let receivedOptions: unknown = null;
  let shouldThrowInstall = true;
  const factory = createCurioObserverMineflayerBridgeFactory(
    {
      installMineflayerObserver(_bot, options) {
        receivedOptions = options;
        if (shouldThrowInstall) {
          throw new Error("install failed");
        }
        return {
          handler: () => false,
          dispose: async () => {
            throw new Error("dispose failed");
          },
        };
      },
    },
    {
      defaultPort: 0,
      heartbeatMs: 12_000,
      stateIntervalMs: 400,
      actionPacing: { intervalMs: 150 },
      onError: (err) => errors.push(err),
    }
  );

  // Non-loopback host defensively falls back to 127.0.0.1.
  const bridge = await factory({
    observer: { enabled: true, host: "0.0.0.0" },
    connection: MODULE_CONNECTION,
    worldIdentity: { worldKey: "w1", worldId: "w1", generation: "g1" },
    dataDir: "/tmp/mc",
  });
  assert.equal(bridge.address?.host, "127.0.0.1");
  const baseUrl = `http://${bridge.address!.host}:${bridge.address!.port}`;
  const botA = { id: "a" };
  const botB = { id: "b" };
  const metaA = {
    bot: botA,
    connection: MODULE_CONNECTION,
    ownerId: "o1",
    sourceEpoch: 1,
  };

  try {
    // Throwing install is isolated and stream stays 503.
    bridge.onBotLifecycle({ kind: "ready", ...metaA });
    assert.equal(errors.length, 1);
    assert.deepEqual(receivedOptions, {
      heartbeatMs: 12_000,
      stateIntervalMs: 400,
      actionPacing: { intervalMs: 150 },
    });
    const streamRes = await fetch(`${baseUrl}/api/observer/stream`);
    assert.equal(streamRes.status, 503);

    // Succeeding install whose dispose() rejects on detach/close is isolated.
    shouldThrowInstall = false;
    bridge.onBotLifecycle({ kind: "ready", ...metaA });
    // Detaching a different bot does not clear currentBot, still disposes active observer.
    bridge.onBotLifecycle({ kind: "detached", ...metaA, bot: botB });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(errors.length, 2);

    // Re-install then reject during bridge.close().
    bridge.onBotLifecycle({ kind: "ready", ...metaA });
    await bridge.close();
    assert.equal(errors.length, 3);
  } finally {
    await bridge.close();
  }
});

test("createCurioObserverMineflayerBridgeFactory surfaces server listen errors", async () => {
  const factory = createCurioObserverMineflayerBridgeFactory(
    {
      installMineflayerObserver: () => ({
        handler: () => false,
        dispose: () => undefined,
      }),
    },
    { defaultPort: 0 }
  );
  const first = await factory({
    observer: { enabled: true, host: "127.0.0.1", port: 0 },
    connection: MODULE_CONNECTION,
    worldIdentity: { worldKey: "w1", worldId: "w1", generation: "g1" },
    dataDir: "/tmp/mc",
  });
  try {
    await assert.rejects(
      async () =>
        await factory({
          observer: {
            enabled: true,
            host: "127.0.0.1",
            port: first.address!.port,
          },
          connection: MODULE_CONNECTION,
          worldIdentity: { worldKey: "w1", worldId: "w1", generation: "g1" },
          dataDir: "/tmp/mc",
        })
    );
  } finally {
    await first.close();
  }
});

test("findSafeSurfaceSpot locates nearest safe overworld surface and rejects hazards or other dimensions", () => {
  const blocks = new Map<string, string>();
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  // Ground at y=63 around (0, 64, 0); lava at (0, 63, 0), roof-blocked at (-1, 65, 0), safe grass at (1, 63, 0)
  for (let x = -2; x <= 2; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      blocks.set(key(x, 63, z), x === 0 && z === 0 ? "lava" : "grass_block");
      for (let y = 64; y <= 70; y += 1) {
        blocks.set(key(x, y, z), "air");
      }
    }
  }
  blocks.set(key(-1, 65, 0), "stone");
  const makeBot = (dimension: string) => ({
    entity: { position: { x: 0.5, y: 64, z: 0.5 } },
    game: { dimension },
    blockAt: (pos: { x: number; y: number; z: number }) => {
      const name = blocks.get(key(pos.x, pos.y, pos.z));
      return name === undefined ? null : { name };
    },
  });

  const spot = findSafeSurfaceSpot(makeBot("minecraft:overworld"), {
    maxRadius: 2,
    maxSkyY: 70,
  });
  assert.ok(spot !== null);
  assert.equal(spot.dimension, "overworld");
  assert.equal(spot.y, 64);
  assert.equal(spot.x === 0 && spot.z === 0, false);

  assert.equal(
    findSafeSurfaceSpot(makeBot("minecraft:the_nether"), {
      maxRadius: 2,
      maxSkyY: 70,
    }),
    null
  );
  assert.equal(findSafeSurfaceSpot(null), null);
  assert.equal(findSafeSurfaceSpot({ game: {} }), null);
  // Missing/invalid position, missing blockAt, throwing blockAt, and completely unloaded chunks all return null.
  assert.equal(
    findSafeSurfaceSpot({
      game: { dimension: "overworld" },
      entity: { position: { x: Number.NaN, y: 64, z: 0 } },
    }),
    null
  );
  assert.equal(
    findSafeSurfaceSpot({
      game: { dimension: "overworld" },
      entity: { position: { x: 0, y: 64, z: 0 } },
    }),
    null
  );
  assert.equal(
    findSafeSurfaceSpot({
      game: { dimension: "overworld" },
      entity: { position: { x: 0, y: 64, z: 0 } },
      blockAt: () => {
        throw new Error("chunk error");
      },
    }),
    null
  );
  // Stone ceiling at y=66 directly over stone floor at y=64 forces head passable check to reject and return null.
  assert.equal(
    findSafeSurfaceSpot(
      {
        game: { dimension: "overworld" },
        entity: { position: { x: 0, y: 64, z: 0 } },
        blockAt: ({ y }: { x: number; y: number; z: number }) =>
          y === 64 || y === 66 ? { name: "stone" } : { name: "air" },
      },
      { maxRadius: 0, maxSkyY: 66 }
    ),
    null
  );
});
