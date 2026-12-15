import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { MinecraftAdapterError, createMinecraftAdapter } from "../src/index.ts";
import type { MinecraftAdapterErrorCode, MinecraftCreateBotOptions } from "../src/index.ts";
import {
  CONFIG,
  createAdapter,
  createTransport,
  InjectedFakeBot,
  start,
} from "./fixtures/fake-transport.ts";

const EXPECTED_MANIFEST = {
  adapterId: "minecraft-mineflayer",
  gameId: "minecraft",
  extensionVersion: "0.1.0",
  capabilities: [
    "observation.snapshot",
    "observation.event_source",
    "observation.game_clock",
    "observation.blocks",
    "action.look",
    "action.press_keys",
    "action.move_step",
    "action.walk_waypoints",
    "action.mine_cell",
    "action.place_cell",
    "action.interact",
    "action.use_item",
    "action.use_item_hold",
    "action.hit_entity",
    "action.equip",
    "action.dismount",
    "action.steer_vehicle",
    "action.respawn",
    "action.chat_send",
    "action.window_click",
    "action.inventory_transfer",
    "action.inventory_toss",
    "action.inventory_merge",
    "action.craft_recipe",
    "action.furnace_operate",
    "action.brewing_operate",
    "action.trade_offer",
    "action.anvil_operate",
    "action.enchant_operate",
    "observation.window_inventory",
  ],
  eventTypes: [
    "connection.spawned",
    "connection.ended",
    "connection.kicked",
    "connection.dimension_changed",
    "entity.spawned",
    "entity.removed",
    "entity.approached",
    "entity.fuse",
    "world.explosion",
    "player.health_changed",
    "player.hurt",
    "player.equipment_broken",
    "player.death",
    "player.respawned",
    "chat.message",
  ],
};

const EXPECTED_CREATE_OPTIONS: MinecraftCreateBotOptions = {
  host: "127.0.0.1",
  port: 25565,
  username: "Ludens",
  version: "1.20.1",
  auth: "offline",
  viewDistance: 32,
  respawn: false,
};

async function expectCode(
  promise: Promise<unknown>,
  code: MinecraftAdapterErrorCode
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(
      error instanceof MinecraftAdapterError,
      `expected MinecraftAdapterError, got ${String(error)}`
    );
    assert.equal(error.code, code);
    return true;
  });
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("import, construction, and shutdown before start open no connection", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport);

  assert.deepEqual(adapter.manifest, EXPECTED_MANIFEST);
  assert.equal(transport.calls.length, 0);

  await adapter.shutdown();
  assert.equal(transport.calls.length, 0);

  await expectCode(adapter.initialize(), "closed");
  assert.equal(transport.calls.length, 0);
});

test("concurrent initialize creates one connection and both waiters finish on first spawn", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport);

  const first = adapter.initialize();
  const second = adapter.initialize();

  assert.equal(transport.calls.length, 1);
  assert.deepEqual(transport.calls[0], EXPECTED_CREATE_OPTIONS);
  assert.equal(transport.calls[0].respawn, false);

  transport.bots[0].emit("spawn");
  await Promise.all([first, second]);

  await adapter.initialize();
  assert.equal(transport.calls.length, 1);

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
  assert.deepEqual(transport.bots[0].terminations.length, 1);
});

test("invalid configuration is reported before any connection is created", async (t) => {
  const cases = [
    { label: "missing host", config: { ...CONFIG, host: "" } },
    { label: "port below range", config: { ...CONFIG, port: 0 } },
    { label: "port above range", config: { ...CONFIG, port: 65536 } },
    { label: "missing username", config: { ...CONFIG, username: "" } },
    { label: "unsupported game version", config: { ...CONFIG, version: "1.20.2" } },
  ];

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = createTransport();
      const adapter = createMinecraftAdapter(item.config, {
        createBot: transport.createBot,
      });

      await expectCode(adapter.initialize(), "invalid_config");
      assert.equal(transport.calls.length, 0);
    });
  }
});

test("initialize failures are distinguishable and leave no hanging wait", async (t) => {
  await t.test("createBot throws", async () => {
    const adapter = createMinecraftAdapter(CONFIG, {
      createBot: () => {
        throw new Error("connection refused");
      },
    });

    await assert.rejects(adapter.initialize(), (error: unknown) => {
      assert.ok(error instanceof MinecraftAdapterError);
      assert.equal(error.code, "create_failed");
      assert.match(error.message, /connection refused/);
      return true;
    });
    await adapter.shutdown();
  });

  await t.test("kicked before spawn", async () => {
    const transport = createTransport();
    const adapter = createAdapter(transport);

    const pending = adapter.initialize();
    transport.bots[0].emit("kicked", "server is full");

    await expectCode(pending, "kicked");
    assert.equal(transport.calls.length, 1);
    await assert.rejects(adapter.initialize(), (error: unknown) => {
      assert.ok(error instanceof MinecraftAdapterError);
      assert.match(error.message, /server is full/);
      return true;
    });
    transport.bots[0].emit("end", "kicked");
    await adapter.shutdown();
  });

  await t.test("end before spawn", async () => {
    const transport = createTransport();
    const adapter = createAdapter(transport);

    const pending = adapter.initialize();
    transport.bots[0].emit("end", "socketClosed");

    await expectCode(pending, "ended_before_spawn");
    assert.equal(transport.calls.length, 1);
    await adapter.shutdown();
  });

  await t.test("initialize timeout closes the failed connection once", async () => {
    let destroyed = 0;
    const transport = createTransport("end-only", { onDestroy: () => { destroyed += 1; } });
    const adapter = createAdapter(transport, { initializeTimeoutMs: 25 });

    await expectCode(adapter.initialize(), "initialize_timeout");
    assert.equal(transport.bots[0].terminations.length, 1);
    assert.match(transport.bots[0].terminations[0], /^end:/);
    assert.equal(destroyed, 1, "a timed-out connection must be closed at the socket");

    transport.bots[0].emit("end", "timeout");
    await adapter.shutdown();
    assert.equal(transport.bots[0].terminations.length, 1);
  });

  await t.test("non-terminal error before spawn keeps waiting", async () => {
    const transport = createTransport();
    const adapter = createAdapter(transport);
    let settled = false;

    const pending = adapter.initialize().finally(() => {
      settled = true;
    });
    transport.bots[0].emit("error", new Error("transient"));

    await settle();
    assert.equal(settled, false);

    transport.bots[0].emit("spawn");
    await pending;

    const closing = adapter.shutdown();
    transport.bots[0].emit("end", "client");
    await closing;
  });

  await t.test("error before end is attached to the end failure", async () => {
    const transport = createTransport();
    const adapter = createAdapter(transport);
    const failure = new Error("transient");
    const pending = adapter.initialize();

    transport.bots[0].emit("error", failure);
    transport.bots[0].emit("end", "socketClosed");

    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof MinecraftAdapterError);
      assert.equal(error.code, "ended_before_spawn");
      assert.equal(error.cause, failure);
      return true;
    });
    await adapter.shutdown();
  });

  await t.test("initialize timeout carries the last SDK error", async () => {
    const transport = createTransport("end-only");
    const adapter = createAdapter(transport, { initializeTimeoutMs: 25 });
    const failure = new Error("handshake stalled");
    const pending = adapter.initialize();

    transport.bots[0].emit("error", failure);

    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof MinecraftAdapterError);
      assert.equal(error.code, "initialize_timeout");
      assert.equal(error.cause, failure);
      return true;
    });

    transport.bots[0].emit("end", "timeout");
    await adapter.shutdown();
  });
});

test("kicked before spawn requests one close and late events preserve the first cause", async () => {
  let destroyed = 0;
  const transport = createTransport("injected", { onDestroy: () => { destroyed += 1; } });
  const adapter = createAdapter(transport);

  const pending = adapter.initialize();
  const bot = transport.bots[0];
  bot.emit("kicked", "server is full");

  await expectCode(pending, "kicked");
  assert.deepEqual(bot.terminations, ["quit:ludens.kicked"]);
  assert.equal(destroyed, 1, "a kicked connection must be closed, not merely asked to quit");

  // The SDK may still deliver end after a kick. It confirms cleanup but must
  // not change the first termination fact.
  bot.emit("end", "kicked");
  await settle();
  assert.equal(bot.terminations.length, 1);

  // A late spawn from the same connection must not revive the owner.
  bot.emit("spawn");
  await settle();
  await assert.rejects(adapter.initialize(), (error: unknown) => {
    assert.ok(error instanceof MinecraftAdapterError);
    assert.equal(error.code, "closed");
    assert.match(error.message, /server is full/);
    return true;
  });
  assert.equal(transport.calls.length, 1);

  await adapter.shutdown();
  assert.equal(bot.terminations.length, 1);
});

test("kicked before spawn without end reports an unconfirmed close instead of hanging", async () => {
  const transport = createTransport("injected");
  const adapter = createAdapter(transport, { closeTimeoutMs: 25 });

  const pending = adapter.initialize();
  const bot = transport.bots[0];
  bot.emit("kicked", "not whitelisted");
  await expectCode(pending, "kicked");

  await expectCode(adapter.shutdown(), "close_unconfirmed");
  assert.equal(bot.terminations.length, 1);
  await expectCode(adapter.shutdown(), "close_unconfirmed");
  assert.equal(bot.terminations.length, 1);

  bot.emit("end", "kicked");
  await adapter.shutdown();
  assert.equal(bot.terminations.length, 1);
});

test("bounded lifecycle timers keep the process alive until they settle", () => {
  const child = fileURLToPath(new URL("./fixtures/timer-delivery-child.ts", import.meta.url));

  for (const [mode, code] of [
    ["initialize-timeout", "initialize_timeout"],
    ["close-timeout", "close_unconfirmed"],
  ] as const) {
    const result = spawnSync(process.execPath, [child, mode], {
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(result.status, 0, `${mode} exited ${String(result.status)}: ${result.stderr}`);
    assert.match(result.stdout, new RegExp(`REJECTED:${code}`), `${mode} must deliver its bounded result`);
  }
});

test("unexpected end and owner shutdown are distinguishable after the fact", async (t) => {
  await t.test("unexpected end keeps its reason", async () => {
    const transport = createTransport();
    const adapter = createAdapter(transport);
    await start(adapter, transport);

    transport.bots[0].emit("end", "server closed");
    await adapter.shutdown();

    await assert.rejects(adapter.initialize(), (error: unknown) => {
      assert.ok(error instanceof MinecraftAdapterError);
      assert.equal(error.code, "closed");
      assert.match(error.message, /server closed/);
      return true;
    });
  });

  await t.test("owner shutdown is reported as intentional", async () => {
    const transport = createTransport("injected");
    const adapter = createAdapter(transport);
    await start(adapter, transport);

    const closing = adapter.shutdown();
    transport.bots[0].emit("end", "client");
    await closing;

    await assert.rejects(adapter.initialize(), (error: unknown) => {
      assert.ok(error instanceof MinecraftAdapterError);
      assert.equal(error.code, "closed");
      assert.match(error.message, /closed by shutdown/);
      return true;
    });
  });
});

test("shutdown while initializing cancels the wait and confirms end", async () => {
  const transport = createTransport("end-only");
  const adapter = createAdapter(transport);

  const pending = adapter.initialize();
  const closing = adapter.shutdown();

  await expectCode(pending, "closed_during_initialize");
  assert.equal(transport.bots[0].terminations.length, 1);
  assert.match(transport.bots[0].terminations[0], /^end:/);

  transport.bots[0].emit("spawn");
  await settle();
  await expectCode(adapter.initialize(), "closed");

  transport.bots[0].emit("end", "client");
  await closing;

  assert.equal(transport.calls.length, 1);
  assert.equal(transport.bots[0].terminations.length, 1);
});

test("repeated shutdown requests one termination and shares cleanup", async () => {
  const transport = createTransport("injected");
  const adapter = createAdapter(transport);

  await start(adapter, transport);

  const first = adapter.shutdown();
  const second = adapter.shutdown();

  assert.equal(transport.bots[0].terminations.length, 1);
  assert.match(transport.bots[0].terminations[0], /^quit:/);

  transport.bots[0].emit("end", "client");
  await Promise.all([first, second]);

  await adapter.shutdown();
  assert.equal(transport.bots[0].terminations.length, 1);
});

test("unconfirmed close is reported and can be confirmed later without a second request", async () => {
  let destroyed = 0;
  const transport = createTransport("injected", { onDestroy: () => { destroyed += 1; } });
  const adapter = createAdapter(transport, { closeTimeoutMs: 25 });

  await start(adapter, transport);

  await expectCode(adapter.shutdown(), "close_unconfirmed");
  assert.equal(transport.bots[0].terminations.length, 1);
  assert.equal(destroyed, 1, "an unconfirmed close must release the socket");

  await expectCode(adapter.shutdown(), "close_unconfirmed");
  assert.equal(transport.bots[0].terminations.length, 1);

  transport.bots[0].emit("end", "client");
  await adapter.shutdown();
  assert.equal(transport.bots[0].terminations.length, 1);
});

test("unexpected end loses readiness without reconnecting or resurrecting", async () => {
  const transport = createTransport("injected");
  const adapter = createAdapter(transport);

  await start(adapter, transport);

  transport.bots[0].emit("end", "server closed");

  await adapter.shutdown();
  assert.equal(transport.bots[0].terminations.length, 0);
  assert.equal(transport.calls.length, 1);

  await expectCode(adapter.initialize(), "closed");
  assert.equal(transport.calls.length, 1);

  transport.bots[0].emit("spawn");
  await settle();
  await expectCode(adapter.initialize(), "closed");
  assert.equal(transport.calls.length, 1);
});

test("kicked after spawn also ends the owner", async () => {
  const transport = createTransport("injected");
  const adapter = createAdapter(transport);

  await start(adapter, transport);
  transport.bots[0].emit("kicked", "banned");

  await assert.rejects(adapter.initialize(), (error: unknown) => {
    assert.ok(error instanceof MinecraftAdapterError);
    assert.equal(error.code, "closed");
    assert.match(error.message, /banned/);
    return true;
  });
  assert.equal(transport.calls.length, 1);

  const closing = adapter.shutdown();
  await settle();
  assert.equal(transport.bots[0].terminations.length, 1);
  transport.bots[0].emit("end", "kicked");
  await closing;

  await assert.rejects(adapter.initialize(), (error: unknown) => {
    assert.ok(error instanceof MinecraftAdapterError);
    assert.match(error.message, /banned/);
    return true;
  });
});

test("non-serializable and missing reasons remain diagnosable", async (t) => {
  await t.test("circular kicked reason", async () => {
    const transport = createTransport();
    const adapter = createAdapter(transport);
    const pending = adapter.initialize();
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    transport.bots[0].emit("kicked", circular);

    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof MinecraftAdapterError);
      assert.equal(error.code, "kicked");
      assert.match(error.message, /\[object Object\]/);
      return true;
    });

    transport.bots[0].emit("end", "kicked");
    await adapter.shutdown();
  });

  await t.test("missing end reason", async () => {
    const transport = createTransport();
    const adapter = createAdapter(transport);
    const pending = adapter.initialize();

    transport.bots[0].emit("end");

    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof MinecraftAdapterError);
      assert.equal(error.code, "ended_before_spawn");
      assert.match(error.message, /undefined/);
      return true;
    });

    await adapter.shutdown();
  });
});

test("a throwing termination call is recorded and never reports success", async () => {
  const bot = new InjectedFakeBot();
  bot.quit = () => {
    throw new Error("quit failed");
  };
  const adapter = createMinecraftAdapter(CONFIG, {
    createBot: () => bot,
    closeTimeoutMs: 20,
  });

  const initialized = adapter.initialize();
  bot.emit("spawn");
  await initialized;

  await assert.rejects(adapter.shutdown(), (error: unknown) => {
    assert.ok(error instanceof MinecraftAdapterError);
    assert.equal(error.code, "close_unconfirmed");
    assert.ok(error.cause instanceof Error);
    assert.equal(error.cause.message, "quit failed");
    return true;
  });

  bot.emit("end", "client");
  await adapter.shutdown();
});

test("SDK-originated respawn commands are dropped while other writes pass through", async () => {
  const writes: { name: string; params: unknown }[] = [];

  class ClientFakeBot extends InjectedFakeBot {
    readonly _client = {
      write: (name: string, params?: unknown) => {
        writes.push({ name, params });
        return true;
      },
    };
  }

  // Keep the guard test tied to the locked SDK's actual win_game shape.
  const gamePlugin = await readFile(
    new URL("../node_modules/mineflayer/lib/plugins/game.js", import.meta.url),
    "utf8"
  );
  assert.match(gamePlugin, /write\('client_command',\s*\{\s*action:\s*0\s*\}\)/);

  const bot = new ClientFakeBot();
  const adapter = createMinecraftAdapter(CONFIG, { createBot: () => bot });
  const initialized = adapter.initialize();
  bot.emit("spawn");
  await initialized;

  bot._client.write("client_command", { actionId: 0 });
  bot._client.write("client_command", { payload: 0 });
  // Locked Mineflayer's win_game path uses `action`; the serializer ignores
  // it and defaults actionId to 0. An empty object behaves the same way.
  bot._client.write("client_command", { action: 0 });
  bot._client.write("client_command", {});
  bot._client.write("client_command", { action: 1 });
  bot._client.write("client_command", { actionId: 1 });
  bot._client.write("client_command", { payload: 1 });
  bot._client.write("chat_message", { message: "hello" });
  bot._client.write("client_command", null);

  assert.deepEqual(writes, [
    { name: "client_command", params: { actionId: 1 } },
    { name: "client_command", params: { payload: 1 } },
    { name: "chat_message", params: { message: "hello" } },
    { name: "client_command", params: null },
  ]);

  const closing = adapter.shutdown();
  bot.emit("end", "client");
  await closing;
});

test("production dependency is the locked Mineflayer SDK", async () => {
  const packageJson = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8")
  ) as { dependencies: Record<string, string> };

  assert.equal(packageJson.dependencies.mineflayer, "4.39.0");
  assert.equal(
    Object.keys(packageJson.dependencies).some((name) => name.includes("viewer")),
    false,
    "the adapter must not carry a viewer dependency"
  );

  const source = await readFile(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.equal(
    /scheduleReconnect|setInterval|prismarine-viewer/.test(source),
    false,
    "the adapter must not contain a reconnect scheduler or viewer startup"
  );

  const mineflayer = (await import("mineflayer")) as {
    createBot?: unknown;
  };
  assert.equal(typeof mineflayer.createBot, "function");

  const adapter = createMinecraftAdapter(CONFIG);
  assert.deepEqual(adapter.manifest, EXPECTED_MANIFEST);
});
