import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { MinecraftActionBotView } from "../src/actions/bot.ts";
import type { MinecraftActionExecution } from "../src/actions/execution.ts";

import {
  isSupportedMerchantEntityName,
  observeEntityInteractionOffers,
  openMerchantWindow,
  readMerchantOffers,
  summarizeMerchantOffers,
} from "../src/inventory/merchant.ts";

const require = createRequire(import.meta.url);
const requireMineflayerDependency = createRequire(require.resolve("mineflayer"));
const registry = requireMineflayerDependency("minecraft-data")("1.20.1") as {
  readonly entitiesByName: Record<string, { readonly id: number }>;
  readonly itemsByName: Record<string, { readonly id: number }>;
  supportFeature(name: string): boolean;
};

const emerald = { name: "emerald", count: 5 };
const book = { name: "book", count: 1 };
const bread = { name: "bread", count: 3 };
const basicOffer = { inputItem1: emerald, outputItem: bread };

function slot(name: string, itemCount: number, nbtData?: object) {
  return { present: true, itemId: registry.itemsByName[name].id, itemCount, nbtData };
}

const packetOffer = {
  inputItem1: slot("emerald", 5),
  inputItem2: slot("book", 1),
  outputItem: slot("enchanted_book", 1, {
    type: "compound",
    name: "",
    value: {
      StoredEnchantments: {
        type: "list",
        value: {
          type: "compound",
          value: [{ id: { type: "string", value: "minecraft:mending" }, lvl: { type: "short", value: 1 } }],
        },
      },
    },
  }),
  demand: 3,
  priceMultiplier: 0.2,
  specialPrice: -1,
  nbTradeUses: 2,
  maximumNbTradeUses: 12,
};

test("recognizes merchant entity names across transport spellings", () => {
  const cases = [
    ["villager", true],
    [" minecraft:wandering_trader ", true],
    ["Wandering_Trader", true],
    ["zombie_villager", false],
    [null, false],
    [undefined, false],
  ] as const;
  for (const [name, supported] of cases) {
    assert.equal(isSupportedMerchantEntityName(name), supported, String(name));
  }
});

test("observes frozen SDK offers with a bounded summary and distinct empty and unreadable states", () => {
  const offers = readMerchantOffers({
    trades: [
      {
        ...basicOffer,
        inputItem2: book,
        outputItem: { ...bread, enchants: ["sharpness", { name: "unbreaking", lvl: NaN }, null] },
        realPrice: 4,
        nbTradeUses: 1,
        maximumNbTradeUses: 12,
      },
      { ...basicOffer, hasItem2: false, inputItem2: book, realPrice: Infinity, tradeDisabled: true },
      { ...basicOffer, hasItem2: true, inputItem2: book, nbTradeUses: 12, maximumNbTradeUses: 12 },
    ],
  }, { packetTrades: [], registry });

  assert.ok(offers);
  assert.ok(Object.isFrozen(offers));
  for (const offer of offers) {
    for (const value of [offer, offer.input, offer.second, offer.output, offer.output.enchants, offer.outputEnchantLabels]) {
      if (value !== null) assert.ok(Object.isFrozen(value));
    }
    assert.notEqual(offer.input, emerald);
  }
  assert.equal(
    summarizeMerchantOffers(offers, 2),
    "#0 emerald x4 (base 5) + book x1 -> bread[sharpness, unbreaking] x3 (1/12 uses); " +
    "#1 emerald x5 -> bread x3 (uses unknown, disabled); +1 more",
  );
  assert.equal(offers[2].disabled, true, "exhausted offers are disabled");
  assert.equal(summarizeMerchantOffers(readMerchantOffers({ trades: [] })), "offers: none");

  const invalid = [
    ["missing trades", {}],
    ["non-object offer", { trades: [null] }],
    ["missing input", { trades: [{ outputItem: bread }] }],
    ["missing output", { trades: [{ inputItem1: emerald }] }],
    ["missing required second input", { trades: [{ ...basicOffer, hasItem2: true }] }],
    ["non-positive effective price", { trades: [{ ...basicOffer, realPrice: 0 }] }],
    ["partial offer list", { trades: [basicOffer, null] }],
  ] as const;
  for (const [label, window] of invalid) {
    assert.equal(readMerchantOffers(window), null, label);
  }
  assert.equal(summarizeMerchantOffers(null), "offers: unreadable");
});

test("decodes Java trade_list prices and enchantments with the 1.20.1 registry", () => {
  const cases = [
    ["demand and discount", {}, 7],
    ["no negative demand surcharge", { demand: -3 }, 4],
    ["lower clamp", { specialPrice: -100 }, 1],
    ["stack cap", { inputItem1: slot("book", 5), specialPrice: 100 }, 64],
    ["unstackable input cap", { inputItem1: slot("wooden_sword", 1), specialPrice: 100 }, 1],
    ["non-finite multiplier", { priceMultiplier: Infinity }, 4],
    ["missing adjustment", { specialPrice: undefined }, 5],
    ["non-finite demand", { demand: NaN }, 5],
  ] as const;
  for (const [label, fields, expectedPrice] of cases) {
    const offers = readMerchantOffers(null, { packetTrades: [{ ...packetOffer, ...fields }], registry });
    assert.ok(offers, label);
    assert.equal(offers[0].price, expectedPrice, label);
    assert.equal(offers[0].second?.name, "book", label);
    assert.deepEqual(offers[0].outputEnchantLabels, ["mending 1"], label);
  }

  const offers = readMerchantOffers({}, { packetTrades: [packetOffer], registry });
  assert.equal(
    summarizeMerchantOffers(offers),
    "#0 emerald x7 (base 5) + book x1 -> enchanted_book[mending 1] x1 (2/12 uses)",
  );
  assert.equal(readMerchantOffers({}, { packetTrades: [packetOffer] }), null);
  assert.equal(readMerchantOffers({}, { packetTrades: [packetOffer], registry: {} }), null);
  assert.deepEqual(readMerchantOffers({}, { packetTrades: [], registry }), []);
  assert.equal(readMerchantOffers(null, {
    packetTrades: [{ ...packetOffer, outputItem: undefined }],
    registry,
  }), null);

  for (const inputItem2 of [undefined, { present: false }, { ...slot("book", 0) }, {}, { blockId: -1 }]) {
    const offers = readMerchantOffers({}, { packetTrades: [{ ...packetOffer, inputItem2 }], registry });
    assert.ok(offers);
    assert.equal(offers[0].second, null, JSON.stringify(inputItem2));
  }
});

const Item = requireMineflayerDependency("prismarine-item")(registry) as typeof import("prismarine-item").Item;
type MerchantWindowFixture = Pick<import("prismarine-windows").Window, "id" | "inventoryStart" | "slots"> &
  EventEmitter & { updateSlot(index: number, item: import("prismarine-item").Item | null): void };

const { createWindow } = requireMineflayerDependency("prismarine-windows")("1.20.1") as {
  createWindow(id: number, type: string, title: string): MerchantWindowFixture;
};
const injectVillager = require("mineflayer/lib/plugins/villager.js") as (
  bot: Pick<MinecraftActionBotView, "openEntity" | "openVillager" | "trade">,
  options: { version: string },
) => void;

function makeExecution(bot: MinecraftActionBotView, signal = new AbortController().signal): MinecraftActionExecution {
  return {
    actionId: "merchant-protocol-test",
    actionType: "trade_offer",
    bot,
    signal,
    deadline: Date.now() + 1_000,
    now: Date.now,
    markStarted() {},
    abortCause: () => null,
    checkContext() {},
    sleep: delay,
    acquireControls: () => assert.fail("merchant operations do not acquire movement controls"),
    runSdk: (task) => task(),
    runCleanup: (_packets, task) => task(),
  };
}

function merchantTransport() {
  const window = createWindow(4, "minecraft:merchant", "Merchant");
  const wallet = new Item(registry.itemsByName.emerald.id, 7);
  const paymentBook = new Item(registry.itemsByName.book.id, 1);
  window.updateSlot(window.inventoryStart, wallet);
  window.updateSlot(window.inventoryStart + 1, paymentBook);

  const targets: unknown[] = [];
  const selected: unknown[] = [];
  const received: unknown[] = [];
  const client = Object.assign(new EventEmitter(), {
    write(name: string, data: unknown) {
      assert.equal(name, "select_trade");
      selected.push(data);
      queueMicrotask(() => {
        window.updateSlot(window.inventoryStart, null);
        window.updateSlot(window.inventoryStart + 1, null);
        window.updateSlot(0, wallet);
        window.updateSlot(1, paymentBook);
        window.updateSlot(2, Item.fromNotch(packetOffer.outputItem));
      });
    },
  });
  const bot = Object.assign(new EventEmitter(), {
    _client: client,
    registry,
    supportFeature: registry.supportFeature.bind(registry),
    currentWindow: null as unknown,
    openEntity(this: EventEmitter, entity: unknown) {
      targets.push(entity);
      return new Promise<unknown>((resolve) => this.once("windowOpen", resolve));
    },
    async putAway(index: number) {
      assert.equal(index, 2);
      received.push(window.slots[index]?.name);
      window.updateSlot(index, null);
      window.updateSlot(0, null);
      window.updateSlot(1, null);
    },
  }) satisfies MinecraftActionBotView;
  const plugin: Pick<MinecraftActionBotView, "openEntity" | "openVillager" | "trade"> = bot;
  injectVillager(plugin, { version: "1.20.1" });
  return { bot, client, window, plugin, targets, selected, received };
}

test("opens villager and wandering trader windows through the locked Mineflayer plugin and trades", async (t) => {
  for (const [name, entityType] of [["villager", 108], ["wandering_trader", 110]] as const) {
    await t.test(name, async (t) => {
      // Mineflayer leaves its own 20-second timers pending after slot events resolve.
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const { bot, client, window, plugin, targets, selected, received } = merchantTransport();
      const entity = Object.freeze({ id: 42, entityType, position: { x: 0, y: 64, z: 0 } });
      const opening = openMerchantWindow(makeExecution(bot), entity);
      bot.currentWindow = window;
      bot.emit("windowOpen", window);
      client.emit("trade_list", { windowId: window.id, trades: [structuredClone(packetOffer)] });

      assert.equal(await opening, window);
      assert.deepEqual(entity.entityType, entityType);
      assert.equal(Reflect.get(targets[0] as object, "entityType"), 108);
      assert.equal(Reflect.get(targets[0] as object, "id"), entity.id);
      assert.equal(Reflect.get(targets[0] as object, "position"), entity.position);
      assert.equal(
        summarizeMerchantOffers(readMerchantOffers(window)),
        "#0 emerald x7 (base 5) + book x1 -> enchanted_book[mending 1] x1 (2/12 uses)",
      );

      assert.ok(plugin.trade);
      await plugin.trade(window, 0, 1);
      assert.deepEqual(selected, [{ slot: 0 }]);
      assert.deepEqual(received, ["enchanted_book"]);
      assert.equal(window.slots[0], null);
      assert.equal(window.slots[1], null);
      assert.equal(readMerchantOffers(window)?.[0].uses, 3);
      window.emit("close");
      assert.equal(client.listenerCount("trade_list"), 0);
      assert.equal(bot.listenerCount("windowOpen"), 0);
    });
  }
});

test("cleans up Mineflayer listeners when opening times out or is interrupted", async (t) => {
  for (const mode of ["timeout", "abort"] as const) {
    await t.test(mode, async () => {
      const { bot, client } = merchantTransport();
      const controller = new AbortController();
      const execution = makeExecution(bot, controller.signal);
      const opening = openMerchantWindow(execution, { entityType: 108 }, { timeoutMs: 10 });
      assert.equal(bot.listenerCount("windowOpen"), 1);
      assert.equal(client.listenerCount("trade_list"), 1);
      if (mode === "abort") {
        controller.abort();
        await assert.rejects(opening, { name: "MinecraftActionInterruption", cause: "aborted" });
      } else {
        // A real connection keeps the event loop alive while the deadline is unref'ed.
        const keepAlive = delay(20);
        assert.equal(await opening, null);
        await keepAlive;
      }
      assert.equal(bot.listenerCount("windowOpen"), 0);
      assert.equal(client.listenerCount("trade_list"), 0);
    });
  }
});

test("rejects an unsupported transport before starting an SDK write", async () => {
  const execution = makeExecution({});
  await assert.rejects(openMerchantWindow({
    ...execution,
    runSdk: () => assert.fail("unsupported transports must not start the SDK call"),
  }, {}), { name: "MinecraftActionRejection", stopReason: "unsupported" });
});

test("observes entity-interaction offer packets for the opened window", async (t) => {
  const client = new EventEmitter();
  const bot = Object.assign(new EventEmitter(), { _client: client, registry });
  const observer = observeEntityInteractionOffers(makeExecution(bot));
  t.after(() => observer.dispose());

  assert.equal(client.listenerCount("trade_list"), 1);
  assert.equal((await observer.readOffers({ trades: [basicOffer] }))?.[0].output.name, "bread");

  const pending = observer.readOffers({ id: 4 });
  client.emit("trade_list", null);
  client.emit("trade_list", { windowId: 4, trades: null });
  client.emit("trade_list", { windowId: "4", trades: [] });
  client.emit("trade_list", { windowId: 3, trades: [] });
  await delay(1);
  client.emit("trade_list", { windowId: 4, trades: [packetOffer] });

  assert.equal((await pending)?.[0].output.name, "enchanted_book");
  assert.deepEqual(await observer.readOffers({ id: 3 }), [], "a packet received before readback is available");
  assert.deepEqual(await observer.readOffers({ id: 4, trades: [] }), [], "SDK trades take precedence");
});

test("bounds offer readback and releases listeners when interrupted or disposed", async (t) => {
  for (const mode of ["timeout", "late SDK trades", "abort", "dispose"] as const) {
    await t.test(mode, async (t) => {
      const client = new EventEmitter();
      const bot = Object.assign(new EventEmitter(), { _client: client, registry });
      const controller = new AbortController();
      if (mode === "late SDK trades") t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      const observer = observeEntityInteractionOffers(makeExecution(bot, controller.signal), {
        waitMs: mode === "late SDK trades" ? 1_000 : 10,
      });
      t.after(() => observer.dispose());

      const window = { id: 4, trades: null as unknown };
      const pending = observer.readOffers(window);
      if (mode === "abort") {
        controller.abort();
        await assert.rejects(pending, { name: "MinecraftActionInterruption", cause: "aborted" });
      } else if (mode === "dispose") {
        observer.dispose();
        assert.equal(await pending, null);
        assert.equal(await observer.readOffers(window), null);
      } else if (mode === "late SDK trades") {
        window.trades = [basicOffer];
        t.mock.timers.tick(25);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const result = await Promise.race([pending, Promise.resolve("still waiting")]);
        assert.ok(result && typeof result !== "string", "SDK offers should resolve before the packet wait expires");
        assert.equal(result[0].output.name, "bread");
      } else {
        const keepAlive = delay(25);
        client.emit("trade_list", { windowId: 3, trades: [] });
        assert.equal(await pending, null);
        await keepAlive;
      }
      observer.dispose();
      observer.dispose();
      assert.equal(client.listenerCount("trade_list"), 0);
    });
  }
});

test("preserves existing listeners and reports a window that opens without an SDK result", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const oldListener = () => {};
  const client = new EventEmitter();
  Object.defineProperty(client, "rawListeners", { value: undefined });
  client.once("trade_list", oldListener);
  const seenTargets: unknown[] = [];
  let failOpen!: (error: Error) => void;
  const sdkOpen = new Promise<never>((_resolve, reject) => { failOpen = reject; });
  const bot = Object.assign(new EventEmitter(), {
    _client: client,
    registry: { entitiesByName: { Villager: { id: 108 } } },
    currentWindow: null as unknown,
    openVillager(this: EventEmitter, entity: unknown) {
      seenTargets.push(entity);
      this.once("windowOpen", () => {});
      client.on("trade_list", () => {});
      return sdkOpen;
    },
  });
  Object.defineProperty(bot, "rawListeners", { value: undefined });
  bot.once("windowOpen", oldListener);
  const execution = { ...makeExecution(bot), deadline: 10, now: () => 5 };
  const opening = openMerchantWindow(execution, { entityType: 110 });
  assert.deepEqual(seenTargets.map((target) => Reflect.get(target as object, "entityType")), [108]);
  const window = { id: 4 };
  bot.currentWindow = window;
  t.mock.timers.tick(5);
  assert.equal(await opening, window, "the action deadline bounds waiting for offers");
  assert.deepEqual(bot.listeners("windowOpen"), [oldListener]);
  assert.deepEqual(client.listeners("trade_list"), [oldListener]);
  failOpen(new Error("late SDK failure"));
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test("uses the current window when a transport returns no window, and skips an already aborted open", async () => {
  const window = { id: 4 };
  const bot = {
    registry: { entitiesByName: {} },
    currentWindow: window as unknown,
    async openVillager(entity: unknown) {
      assert.equal(entity, null);
      return undefined;
    },
  };
  assert.equal(await openMerchantWindow(makeExecution(bot), null), window);
  bot.currentWindow = null;
  assert.equal(await openMerchantWindow(makeExecution(bot), null), null);

  const execution = makeExecution(bot, AbortSignal.abort());
  await assert.rejects(openMerchantWindow({
    ...execution,
    abortCause: () => "shutdown",
    runSdk: () => assert.fail("an aborted action must not start the SDK call"),
  }, null), { name: "MinecraftActionInterruption", cause: "shutdown" });
});

test("reads SDK offers even without a packet listener and skips waits without a window id", async () => {
  const observer = observeEntityInteractionOffers(makeExecution({}));
  assert.deepEqual(await observer.readOffers({ trades: [] }), []);
  assert.equal(await observer.readOffers({ id: 4 }), null);
  observer.dispose();

  const client = new EventEmitter();
  const bot = Object.assign(new EventEmitter(), { _client: client, registry });
  const aborted = observeEntityInteractionOffers(makeExecution(bot, AbortSignal.abort()));
  assert.equal(await aborted.readOffers(null), null);
  assert.equal(await aborted.readOffers({ id: "4" }), null);
  await assert.rejects(aborted.readOffers({ id: 4 }), { name: "MinecraftActionInterruption", cause: "aborted" });
  aborted.dispose();
  assert.equal(client.listenerCount("trade_list"), 0);
});
