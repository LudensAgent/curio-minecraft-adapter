import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildAnvilNameItemPacket,
  buildEnchantItemPacket,
  enchantmentLabelsOf,
  enchantmentNameById,
  formatEnchantingOption,
  formatEnchantmentBracket,
} from "../src/inventory/workstation-protocol.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { captureMinecraftSnapshot } from "../src/perception/snapshot.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
  type FakeBlock,
  type FakeItem,
} from "./fixtures/action-owner.ts";

const require = createRequire(import.meta.url);
const { createSerializer, createDeserializer } = require(
  require.resolve("minecraft-protocol/src/transforms/serializer", {
    paths: [require.resolve("mineflayer")],
  })
) as {
  createSerializer(opts: { state: string; isServer: boolean; version: string }): {
    createPacketBuffer(packet: { name: string; params: unknown }): Buffer;
  };
  createDeserializer(opts: { state: string; isServer: boolean; version: string }): {
    parsePacketBuffer(buf: Buffer): { data: { name: string; params: Record<string, unknown> } };
  };
};

const ENCHANT_POS = { x: 2, y: 64, z: 0 };
const ANVIL_POS = { x: 2, y: 64, z: 1 };

function item(
  name: string,
  count: number,
  slot: number,
  type: number,
  extra: Partial<FakeItem> = {}
): FakeItem {
  return { name, count, slot, type, ...extra };
}

async function setupWorkstation(options: {
  readonly items?: readonly FakeItem[];
  readonly blocks?: readonly FakeBlock[];
  readonly xpLevel?: number;
}) {
  const dir = await mkdtemp(join(tmpdir(), "mc-enchant-anvil-"));
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    onGround: true,
    items: options.items ?? [],
    blocks: options.blocks ?? [],
    xpLevel: options.xpLevel ?? 30,
  });
  const adapter = createActionAdapter(transport, {
    operationLedgerPath: join(dir, "operations.json"),
    actionTimeoutMs: 10_000,
    idleWindowCloseDelayMs: 60_000,
  });
  const bot = await startActionAdapter(adapter, transport);
  const cleanup = async () => {
    await adapter.shutdown();
    await rm(dir, { recursive: true, force: true });
  };
  return { adapter, bot, clientBus: bot._client, cleanup };
}

test("Java 1.20.1 enchant_item and name_item packets round-trip through real minecraft-protocol serializer", () => {
  const serializer = createSerializer({ state: "play", isServer: false, version: "1.20.1" });
  const deserializer = createDeserializer({ state: "play", isServer: true, version: "1.20.1" });

  for (const option of [0, 1, 2] as const) {
    const packet = buildEnchantItemPacket(7, option);
    assert.deepEqual(packet, { windowId: 7, enchantment: option });
    const raw = serializer.createPacketBuffer({ name: "enchant_item", params: packet });
    const decoded = deserializer.parsePacketBuffer(raw);
    assert.equal(decoded.data.name, "enchant_item");
    assert.equal(decoded.data.params.windowId, 7);
    assert.equal(decoded.data.params.enchantment, option, `option ${option} must survive serialization`);
  }

  const namePacket = buildAnvilNameItemPacket("Excalibur");
  const rawName = serializer.createPacketBuffer({ name: "name_item", params: namePacket });
  const decodedName = deserializer.parsePacketBuffer(rawName);
  assert.equal(decodedName.data.name, "name_item");
  assert.equal(decodedName.data.params.name, "Excalibur");

  // Verify Java 1.20.1 enchantment registry decoding and label formatting.
  assert.equal(enchantmentNameById(0), "protection");
  assert.equal(enchantmentNameById(13), "sharpness");
  assert.equal(enchantmentNameById(20), "efficiency");
  assert.equal(enchantmentNameById(23), "fortune");
  assert.equal(enchantmentNameById(37), "mending");
  assert.equal(enchantmentNameById(-1), null);
  assert.equal(enchantmentNameById(9999), null);
  assert.equal(
    enchantmentNameById(99, { enchantments: { 99: { name: "minecraft:custom_test" } } }),
    "custom_test"
  );
  assert.deepEqual(
    enchantmentLabelsOf([
      { name: "minecraft:efficiency", lvl: 4 },
      { id: "minecraft:unbreaking", lvl: 3 },
      "minecraft:mending",
      { name: "silk_touch" },
      null,
    ]),
    ["efficiency 4", "unbreaking 3", "mending", "silk_touch"]
  );
  assert.equal(enchantmentLabelsOf(null), null);
  assert.equal(formatEnchantmentBracket(null), "");
  assert.equal(formatEnchantmentBracket(["fortune 3"]), " [fortune 3]");
  assert.equal(
    formatEnchantingOption({ option: 0, requiredLevel: null, lapisCost: 1, clueEnchantment: null, clueLevel: null }),
    "#0 unknown"
  );
  assert.equal(
    formatEnchantingOption({ option: 1, requiredLevel: 0, lapisCost: 2, clueEnchantment: null, clueLevel: null }),
    "#1 unavailable"
  );
  assert.equal(
    formatEnchantingOption({ option: 2, requiredLevel: 30, lapisCost: 3, clueEnchantment: "mending", clueLevel: null }),
    "#2 lvl 30 (3 lapis, clue: mending)"
  );
});

test("enchant.operate waits past stale level=0, sends enchantment field, handles damaged tools and stacked books, and supports previewOnly", async (t) => {
  await t.test("waits past initial stale level=0, sends option 2 via enchantment field, and waits for real NBT delta on damaged tool", async (sub) => {
    const damagedPickaxe: FakeItem = {
      name: "diamond_pickaxe",
      count: 1,
      slot: 36,
      type: 777,
      durabilityUsed: 14,
      maxDurability: 1561,
      nbt: { Damage: 14 },
      enchants: [],
    };
    const { adapter, bot, clientBus, cleanup } = await setupWorkstation({
      items: [damagedPickaxe, item("lapis_lazuli", 6, 37, 850)],
      blocks: [block("enchanting_table", ENCHANT_POS)],
      xpLevel: 30,
    });
    sub.after(cleanup);

    // Simulate real Mineflayer openEnchantmentTable: stale level=0 on open before item placement.
    const origOpen = bot.openEnchantmentTable.bind(bot);
    bot.openEnchantmentTable = async (blk) => {
      const win = await origOpen(blk);
      (win as unknown as { enchantments: unknown[] }).enchantments = [
        { level: 0, expected: { enchant: -1, level: -1 } },
        { level: 0, expected: { enchant: -1, level: -1 } },
        { level: 0, expected: { enchant: -1, level: -1 } },
      ];
      return win;
    };

    // When slot 0 receives an item, emit delayed craft_progress_bar packets (levels + clues).
    const origClick = bot.clickWindow.bind(bot);
    bot.clickWindow = async (slot, button, mode) => {
      await origClick(slot, button, mode);
      const win = bot.currentWindow;
      if (win !== null && slot === 0 && win.slots[0] !== null) {
        const winId = win.id;
        setTimeout(() => {
          const props: ReadonlyArray<readonly [number, number]> = [
            [0, 7],
            [1, 16],
            [2, 30],
            [3, 1234],
            [4, 20], // efficiency (Java 1.20.1)
            [5, 22], // unbreaking (Java 1.20.1)
            [6, 23], // fortune (Java 1.20.1)
            [7, 1],
            [8, 2],
            [9, 2],
          ];
          for (const [property, value] of props) {
            clientBus.emit("craft_progress_bar", { windowId: winId, property, value });
          }
        }, 30);
      }
    };

    // Delay enchant_item readback by 50ms to ensure damaged tool NBT does NOT falsely pass at 0ms.
    let enchantWritePayload: unknown = null;
    bot.write = (name, params) => {
      bot._client.write(name, params);
      if (name === "enchant_item") {
        enchantWritePayload = params;
        const target = bot.currentWindow!;
        const opt = (params as { enchantment?: number }).enchantment ?? 0;
        setTimeout(() => {
          const current = target.slots[0];
          if (current !== null) {
            target.slots[0] = {
              ...current,
              enchants: [
                { name: "fortune", lvl: opt },
                { name: "efficiency", lvl: 4 },
              ],
              nbt: { Damage: 14, Enchantments: [{ id: "minecraft:fortune", lvl: opt }] },
            };
          }
          if (target.slots[1] !== null) {
            target.slots[1].count -= opt + 1;
            if (target.slots[1].count <= 0) target.slots[1] = null;
          }
          bot.experience.level -= opt + 1;
        }, 50);
      }
      return true;
    };

    const result = await adapter.actions.enchant({
      position: ENCHANT_POS,
      expectedBlock: "enchanting_table",
      item: { namespace: "player", slot: 36 },
      lapis: { namespace: "player", slot: 37 },
      option: 2,
      destination: { namespace: "player", slot: 36 }, // same-slot return!
      expectedEnchantment: "fortune",
      maxXpLevels: 30,
    });

    assert.equal(result.status, "completed", result.summary);
    assert.deepEqual(enchantWritePayload, { windowId: 1, enchantment: 2 });
    assert.equal(bot.currentWindow, null, "enchanting table window must close cleanly");
    const enchantedSlot = result.window?.after.playerSlots.find((s) => s.slot === 36)?.item;
    assert.ok(enchantedSlot?.enchants?.includes("fortune"));
    assert.ok(enchantedSlot?.enchantLabels?.includes("fortune 2"));
    assert.ok(result.summary.includes("fortune 2"), result.summary);
    assert.equal(bot.experience.level, 27);
  });

  await t.test("stacked book moves exactly 1 book to slot 0 and keeps remaining books in source slot", async (sub) => {
    const { adapter, bot, cleanup } = await setupWorkstation({
      items: [item("book", 5, 36, 340), item("lapis_lazuli", 4, 37, 850)],
      blocks: [block("enchanting_table", ENCHANT_POS)],
      xpLevel: 20,
    });
    sub.after(cleanup);

    const result = await adapter.actions.enchant({
      position: ENCHANT_POS,
      expectedBlock: "enchanting_table",
      item: { namespace: "player", slot: 36 },
      lapis: { namespace: "player", slot: 37 },
      option: 1,
      destination: { namespace: "player", slot: 38 },
    });

    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.currentWindow, null);
    assert.equal(bot.inventory.slots[36]?.name, "book");
    assert.equal(bot.inventory.slots[36]?.count, 4);
    assert.equal(bot.inventory.slots[38]?.name, "enchanted_book");
    assert.equal(bot.inventory.slots[38]?.count, 1);
    assert.equal(bot.inventory.slots[37]?.count, 2);
  });

  await t.test("previewOnly=true reports all 3 options with clues without spending XP or lapis", async (sub) => {
    const { adapter, bot, clientBus, cleanup } = await setupWorkstation({
      items: [item("diamond_sword", 1, 36, 770)],
      blocks: [block("enchanting_table", ENCHANT_POS)],
      xpLevel: 18,
    });
    sub.after(cleanup);

    const origOpen = bot.openEnchantmentTable.bind(bot);
    bot.openEnchantmentTable = async (blk) => {
      const win = await origOpen(blk);
      (win as unknown as { enchantments: unknown[] }).enchantments = [
        { level: 0, expected: { enchant: -1, level: -1 } },
        { level: 0, expected: { enchant: -1, level: -1 } },
        { level: 0, expected: { enchant: -1, level: -1 } },
      ];
      return win;
    };
    const origClick = bot.clickWindow.bind(bot);
    bot.clickWindow = async (slot, button, mode) => {
      await origClick(slot, button, mode);
      const win = bot.currentWindow;
      if (win !== null && slot === 0 && win.slots[0] !== null) {
        const winId = win.id;
        for (const [property, value] of [
          [0, 5],
          [1, 14],
          [2, 30],
          [4, 13], // sharpness (Java 1.20.1)
          [5, 17], // fire_aspect (Java 1.20.1)
          [6, 18], // looting (Java 1.20.1)
          [7, 1],
          [8, 1],
          [9, 2],
        ] as const) {
          clientBus.emit("craft_progress_bar", { windowId: winId, property, value });
        }
      }
    };

    const result = await adapter.actions.enchant({
      position: ENCHANT_POS,
      expectedBlock: "enchanting_table",
      item: { namespace: "player", slot: 36 },
      previewOnly: true,
    });

    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.effectsKnown, true);
    assert.equal(bot.currentWindow, null);
    assert.equal(bot.experience.level, 18);
    assert.equal(bot.inventory.slots[36]?.name, "diamond_sword");
    assert.equal(
      bot._client.writes.some((w) => w.name === "enchant_item"),
      false,
      "previewOnly must never send enchant_item"
    );
    assert.match(result.summary, /#0 lvl 5 \(1 lapis, clue: sharpness 1\)/);
    assert.match(result.summary, /#2 lvl 30 \(3 lapis, clue: looting 2\)/);
  });

  for (const tc of [
    {
      label: "already enchanted item refuses cleanly and closes window",
      items: [
        { ...item("diamond_pickaxe", 1, 36, 777), enchants: [{ name: "efficiency", lvl: 2 }] },
        item("lapis_lazuli", 3, 37, 850),
      ],
      xpLevel: 30,
      option: 0 as const,
      destination: 36,
      maxXpLevels: 30,
      serverLevels: null,
      expectedReason: "item_already_enchanted",
    },
    {
      label: "insufficient XP returns staged items, closes window, and never sends enchant_item",
      items: [item("diamond_pickaxe", 1, 36, 777), item("lapis_lazuli", 5, 37, 850)],
      xpLevel: 10,
      option: 2 as const,
      destination: 36,
      maxXpLevels: 30,
      serverLevels: [4, 12, 30] as const,
      expectedReason: "insufficient_xp",
    },
    {
      label: "maxXpLevels exceeded returns staged items, closes window, and never sends enchant_item",
      items: [item("diamond_pickaxe", 1, 36, 777), item("lapis_lazuli", 5, 37, 850)],
      xpLevel: 30,
      option: 2 as const,
      destination: 36,
      maxXpLevels: 15,
      serverLevels: [4, 12, 30] as const,
      expectedReason: "xp_cost_exceeds_authorization",
    },
    {
      label: "occupied destination refuses before staging and closes window",
      items: [
        item("diamond_pickaxe", 1, 36, 777),
        item("lapis_lazuli", 5, 37, 850),
        item("cobblestone", 12, 38, 4),
      ],
      xpLevel: 30,
      option: 0 as const,
      destination: 38,
      maxXpLevels: 30,
      serverLevels: [4, 12, 30] as const,
      expectedReason: "destination_mismatch",
    },
    {
      label: "unenchantable item (all levels stay 0) returns staged items without sending enchant_item",
      items: [item("cobblestone", 1, 36, 4), item("lapis_lazuli", 3, 37, 850)],
      xpLevel: 30,
      option: 0 as const,
      destination: 36,
      maxXpLevels: 30,
      serverLevels: [0, 0, 0] as const,
      expectedReason: "item_not_enchantable",
    },
  ]) {
    await t.test(tc.label, async (sub) => {
      const { adapter, bot, clientBus, cleanup } = await setupWorkstation({
        items: tc.items,
        blocks: [block("enchanting_table", ENCHANT_POS)],
        xpLevel: tc.xpLevel,
      });
      sub.after(cleanup);
      if (tc.serverLevels !== null) {
        const origOpen = bot.openEnchantmentTable.bind(bot);
        bot.openEnchantmentTable = async (blk) => {
          const win = await origOpen(blk);
          (win as unknown as { enchantments: unknown[] }).enchantments = [
            { level: 0, expected: { enchant: -1, level: -1 } },
            { level: 0, expected: { enchant: -1, level: -1 } },
            { level: 0, expected: { enchant: -1, level: -1 } },
          ];
          return win;
        };
        const origClick = bot.clickWindow.bind(bot);
        bot.clickWindow = async (slot, button, mode) => {
          await origClick(slot, button, mode);
          const win = bot.currentWindow;
          if (win !== null && slot === 0 && win.slots[0] !== null) {
            const winId = win.id;
            tc.serverLevels!.forEach((lvl, idx) => {
              clientBus.emit("craft_progress_bar", { windowId: winId, property: idx, value: lvl });
              clientBus.emit("craft_progress_bar", { windowId: winId, property: 4 + idx, value: lvl > 0 ? 20 : -1 });
              clientBus.emit("craft_progress_bar", { windowId: winId, property: 7 + idx, value: lvl > 0 ? 1 : -1 });
            });
          }
        };
      }

      const result = await adapter.actions.enchant({
        position: ENCHANT_POS,
        expectedBlock: "enchanting_table",
        item: { namespace: "player", slot: 36 },
        lapis: { namespace: "player", slot: 37 },
        option: tc.option,
        destination: { namespace: "player", slot: tc.destination },
        maxXpLevels: tc.maxXpLevels,
      });

      assert.equal(result.status, "failed", `${tc.label}: ${result.summary}`);
      assert.equal(result.stopReason, tc.expectedReason, tc.label);
      assert.equal(result.effectsKnown, true, tc.label);
      assert.equal(bot.currentWindow, null, `${tc.label}: window must be closed`);
      assert.equal(bot.experience.level, tc.xpLevel, `${tc.label}: XP must not be spent`);
      assert.equal(bot.inventory.slots[36]?.name, tc.items[0]!.name, `${tc.label}: item must return to slot 36`);
      assert.equal(bot.inventory.slots[37]?.count, tc.items[1]!.count, `${tc.label}: lapis must return to slot 37`);
      assert.equal(
        bot._client.writes.some((w) => w.name === "enchant_item"),
        false,
        `${tc.label}: enchant_item must never be written`
      );
    });
  }
});

test("anvil.operate supports same-slot return, leftover material return, previewOnly, and pre-spend XP guards", async (t) => {
  await t.test("same-slot destination and stacked repair material succeed and return leftover material", async (sub) => {
    const damagedPick: FakeItem = {
      name: "iron_pickaxe",
      count: 1,
      slot: 36,
      type: 740,
      durabilityUsed: 120,
      maxDurability: 250,
    };
    const { adapter, bot, clientBus, cleanup } = await setupWorkstation({
      items: [damagedPick, item("iron_ingot", 8, 37, 700)],
      blocks: [block("anvil", ANVIL_POS)],
      xpLevel: 12,
    });
    sub.after(cleanup);

    const origClick = bot.clickWindow.bind(bot);
    bot.clickWindow = async (slot, button, mode) => {
      await origClick(slot, button, mode);
      const win = bot.currentWindow;
      if (win !== null && slot === 1 && win.slots[0] !== null && win.slots[1] !== null) {
        win.slots[2] = { ...win.slots[0], durabilityUsed: 60 };
        clientBus.emit("craft_progress_bar", { windowId: win.id, property: 0, value: 3 });
      }
      if (win !== null && slot === 2 && mode === 0) {
        bot.experience.level -= 3;
      }
    };

    const result = await adapter.actions.anvil({
      position: ANVIL_POS,
      expectedBlock: "anvil",
      input: { namespace: "player", slot: 36 },
      second: { namespace: "player", slot: 37 },
      destination: { namespace: "player", slot: 36 }, // same-slot destination!
      maxXpLevels: 5,
    });

    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.currentWindow, null);
    assert.equal(bot.inventory.slots[36]?.name, "iron_pickaxe");
    assert.equal(bot.inventory.slots[36]?.durabilityUsed, 60);
    assert.equal(bot.inventory.slots[37]?.name, "iron_ingot");
    assert.equal(bot.inventory.slots[37]?.count, 7, "unconsumed ingots in slot 1 must return to slot 37");
    assert.equal(bot.experience.level, 9);
  });

  await t.test("previewOnly=true reports preview output and repairCost without spending XP", async (sub) => {
    const { adapter, bot, clientBus, cleanup } = await setupWorkstation({
      items: [
        item("diamond_pickaxe", 1, 36, 777),
        { ...item("enchanted_book", 1, 37, 900), enchants: [{ name: "mending", lvl: 1 }] },
      ],
      blocks: [block("anvil", ANVIL_POS)],
      xpLevel: 10,
    });
    sub.after(cleanup);

    const origClick = bot.clickWindow.bind(bot);
    bot.clickWindow = async (slot, button, mode) => {
      await origClick(slot, button, mode);
      const win = bot.currentWindow;
      if (win !== null && slot === 1 && win.slots[0] !== null && win.slots[1] !== null) {
        win.slots[2] = { ...win.slots[0], enchants: [{ name: "mending", lvl: 1 }] };
        clientBus.emit("craft_progress_bar", { windowId: win.id, property: 0, value: 4 });
      }
    };

    const result = await adapter.actions.anvil({
      position: ANVIL_POS,
      expectedBlock: "anvil",
      input: { namespace: "player", slot: 36 },
      second: { namespace: "player", slot: 37 },
      previewOnly: true,
    });

    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.currentWindow, null);
    assert.equal(bot.experience.level, 10);
    assert.equal(bot.inventory.slots[36]?.name, "diamond_pickaxe");
    assert.equal(bot.inventory.slots[37]?.name, "enchanted_book");
    assert.match(result.summary, /diamond_pickaxe \[mending 1\].*cost=4 lvl/);
  });

  for (const tc of [
    { label: "repairCost >= 40 rejects Too Expensive before clicking slot 2", cost: 42, xpLevel: 50, maxXpLevels: 60, produceOutput: true, expectedReason: "anvil_too_expensive" },
    { label: "repairCost > maxXpLevels rejects before clicking slot 2", cost: 12, xpLevel: 30, maxXpLevels: 8, produceOutput: true, expectedReason: "xp_cost_exceeds_authorization" },
    { label: "xpLevel < repairCost rejects insufficient_xp before clicking slot 2", cost: 12, xpLevel: 5, maxXpLevels: 20, produceOutput: true, expectedReason: "insufficient_xp" },
    { label: "incompatible inputs (no slot 2 output) rejects no_anvil_result and returns staged items", cost: 0, xpLevel: 30, maxXpLevels: 20, produceOutput: false, expectedReason: "no_anvil_result" },
  ]) {
    await t.test(tc.label, async (sub) => {
      const { adapter, bot, clientBus, cleanup } = await setupWorkstation({
        items: [
          item("diamond_pickaxe", 1, 36, 777),
          { ...item("enchanted_book", 1, 37, 900), enchants: [{ name: "mending", lvl: 1 }] },
        ],
        blocks: [block("anvil", ANVIL_POS)],
        xpLevel: tc.xpLevel,
      });
      sub.after(cleanup);

      let outputClicked = false;
      const origClick = bot.clickWindow.bind(bot);
      bot.clickWindow = async (slot, button, mode) => {
        if (slot === 2) outputClicked = true;
        await origClick(slot, button, mode);
        const win = bot.currentWindow;
        if (tc.produceOutput && win !== null && slot === 1 && win.slots[0] !== null && win.slots[1] !== null) {
          win.slots[2] = { ...win.slots[0], enchants: [{ name: "mending", lvl: 1 }] };
          clientBus.emit("craft_progress_bar", { windowId: win.id, property: 0, value: tc.cost });
        }
      };

      const result = await adapter.actions.anvil({
        position: ANVIL_POS,
        expectedBlock: "anvil",
        input: { namespace: "player", slot: 36 },
        second: { namespace: "player", slot: 37 },
        destination: { namespace: "player", slot: 36 },
        maxXpLevels: tc.maxXpLevels,
      });

      assert.equal(result.status, "failed", `${tc.label}: ${result.summary}`);
      assert.equal(result.stopReason, tc.expectedReason, tc.label);
      assert.equal(result.effectsKnown, true, tc.label);
      assert.equal(outputClicked, false, `${tc.label}: slot 2 must never be clicked`);
      assert.equal(bot.currentWindow, null, `${tc.label}: anvil window must close`);
      assert.equal(bot.inventory.slots[36]?.name, "diamond_pickaxe");
      assert.equal(bot.inventory.slots[37]?.name, "enchanted_book");
    });
  }

  await t.test("shattered anvil closing window on slot 2 take still confirms result via player inventory fallback", async (sub) => {
    const { adapter, bot, clientBus, cleanup } = await setupWorkstation({
      items: [
        item("diamond_pickaxe", 1, 36, 777),
        { ...item("enchanted_book", 1, 37, 900), enchants: [{ name: "mending", lvl: 1 }] },
      ],
      blocks: [block("damaged_anvil", ANVIL_POS)],
      xpLevel: 15,
    });
    sub.after(cleanup);

    const origClick = bot.clickWindow.bind(bot);
    bot.clickWindow = async (slot, button, mode) => {
      await origClick(slot, button, mode);
      const win = bot.currentWindow;
      if (win !== null && slot === 1 && win.slots[0] !== null && win.slots[1] !== null) {
        win.slots[2] = { ...win.slots[0], enchants: [{ name: "mending", lvl: 1 }] };
        clientBus.emit("craft_progress_bar", { windowId: win.id, property: 0, value: 4 });
      }
      if (win !== null && slot === 2 && mode === 0) {
        // Server breaks damaged_anvil on take, closes window, and deposits output into player slot 36.
        const taken = win.selectedItem!;
        win.selectedItem = null;
        bot.experience.level -= 4;
        bot.closeWindow(win);
        bot.inventory.slots[36] = { ...taken, slot: 36 };
      }
    };

    const result = await adapter.actions.anvil({
      position: ANVIL_POS,
      expectedBlock: "damaged_anvil",
      input: { namespace: "player", slot: 36 },
      second: { namespace: "player", slot: 37 },
      destination: { namespace: "player", slot: 36 },
    });

    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.currentWindow, null);
    assert.equal(bot.experience.level, 11);
    assert.ok(result.summary.includes("mending 1"), result.summary);
  });

  await t.test("previewOnly fails with staging_failed when staging into slot 0 does not verify", async (sub) => {
    for (const kind of ["enchant", "anvil"] as const) {
      const { adapter, bot, cleanup } = await setupWorkstation({
        items: [item("diamond_pickaxe", 1, 36, 777), item("iron_ingot", 1, 37, 700)],
        blocks: [
          block("enchanting_table", ENCHANT_POS),
          block("anvil", ANVIL_POS),
        ],
        xpLevel: 20,
      });
      sub.after(cleanup);
      // Simulate server rejecting every slot click (no item actually moves).
      bot.clickWindow = async () => {};
      const result =
        kind === "enchant"
          ? await adapter.actions.enchant({
              position: ENCHANT_POS,
              expectedBlock: "enchanting_table",
              item: { namespace: "player", slot: 36 },
              previewOnly: true,
            })
          : await adapter.actions.anvil({
              position: ANVIL_POS,
              expectedBlock: "anvil",
              input: { namespace: "player", slot: 36 },
              second: { namespace: "player", slot: 37 },
              previewOnly: true,
            });
      assert.equal(result.status, "failed", `${kind}: ${result.summary}`);
      assert.equal(result.stopReason, "staging_failed", kind);
      assert.match(result.summary, /staging_failed/, kind);
      assert.equal(bot.currentWindow, null, `${kind}: window must close`);
    }
  });
});

test("snapshot and inventory.find_item surface player XP level and exact enchantment labels", async () => {
  const slots: Array<unknown> = Array(46).fill(null);
  const enchantedPick = {
    name: "diamond_pickaxe",
    count: 1,
    slot: 36,
    durabilityUsed: 61,
    maxDurability: 1561,
    enchants: [
      { name: "efficiency", lvl: 4 },
      { name: "unbreaking", lvl: 3 },
    ],
  };
  const mendingBook = {
    name: "enchanted_book",
    count: 1,
    slot: 20,
    enchants: [{ name: "mending", lvl: 1 }],
  };
  slots[36] = enchantedPick;
  slots[20] = mendingBook;

  const bot = {
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 20,
    isAlive: true,
    experience: { level: 27, points: 1200, progress: 0.4 },
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, onGround: true },
    heldItem: enchantedPick,
    inventory: { slots },
    entities: {},
    time: { timeOfDay: 1000 },
  };
  const snapshot = captureMinecraftSnapshot({
    bot,
    captureId: "cap-xp-enchant",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    worldIdentity: "world-1",
    onlineState: "online",
    dimension: "overworld",
    environmentRevision: "rev-1",
    sourceEpoch: 1,
    capturedAt: 1000,
  });

  const statusObs = snapshot.observations.find((o) => o.key === "self.status_summary");
  assert.ok(statusObs?.value?.type === "string" && statusObs.value.value.includes("xp_lvl=27"));
  const xpObs = snapshot.observations.find((o) => o.key === "self.xp_level");
  assert.ok(xpObs?.value?.type === "number" && xpObs.value.value === 27);
  const invObs = snapshot.observations.find((o) => o.key === "inventory.summary");
  assert.ok(invObs?.value?.type === "string");
  assert.ok(invObs.value.value.includes("diamond_pickaxe x1 [efficiency 4, unbreaking 3] (1500/1561) [s36]"), invObs.value.value);
  assert.ok(invObs.value.value.includes("enchanted_book x1 [mending 1] [s20]"), invObs.value.value);
  const heldObs = snapshot.observations.find((o) => o.key === "self.held_item");
  assert.equal(heldObs?.value?.type, "json");
  assert.deepEqual(
    (heldObs?.value as { value: Record<string, unknown> }).value.enchants,
    ["efficiency 4", "unbreaking 3"]
  );

  const capabilities = createMinecraftCapabilities({
    body: {
      actions: {} as never,
      captureSnapshot: () => snapshot,
      readEnvironmentIdentity: () => ({
        worldIdentity: "world-1",
        dimension: "overworld",
        environmentRevision: "rev-1",
        sourceEpoch: 1,
        ownerId: "owner-1",
      }),
      readBlocks: () => ({ facts: [{ status: "observed", block: "chest" }] }),
      readContainerFacts: () => [
        {
          worldIdentity: "world-1",
          worldGeneration: "gen-1",
          dimension: "overworld",
          sourceEpoch: 1,
          position: { x: 4, y: 64, z: 0 },
          blockName: "chest",
          observedAt: 900,
          stale: false,
          confirmedEmpty: false,
          slots: [
            {
              namespace: "window",
              slot: 4,
              item: {
                name: "enchanted_book",
                count: 1,
                type: 900,
                metadata: 0,
                nbtHash: "h1",
                durabilityUsed: null,
                maxDurability: null,
                customName: null,
                enchants: ["fortune"],
                enchantLabels: ["fortune 3"],
                slot: 4,
              },
            },
          ],
        },
      ],
    } as never,
  });

  const found = await capabilities.findItem({ item: "enchanted_book" });
  assert.ok(found.summary.includes("enchanted_book[mending 1] s20"), found.summary);
  assert.ok(found.summary.includes("enchanted_book[fortune 3] w4"), found.summary);
});

test("enchant.operate and anvil.operate pre-reject invalid/blocked equipment & non-container slots with zero side effects and clarify empty window slots", async (t) => {
  const fullStorage = (): FakeItem[] =>
    Array.from({ length: 36 }, (_, idx) => item("cobblestone", 64, 9 + idx, 4));

  for (const tc of [
    {
      label: "enchant.operate rejects 2x2 crafting grid item slot player:1 before opening table",
      items: [item("iron_chestplate", 1, 6, 307), item("lapis_lazuli", 10, 37, 351)],
      run: (adapter: Awaited<ReturnType<typeof setupWorkstation>>["adapter"]) =>
        adapter.actions.enchant({
          position: ENCHANT_POS,
          expectedBlock: "enchanting_table",
          item: { namespace: "player", slot: 1 },
          previewOnly: true,
        }),
      expectedReason: "slot_unavailable",
      expectedMatch: /player slot 1 \(2x2 crafting grid\).*slots 9\.\.44/,
    },
    {
      label: "enchant.operate rejects offhand lapis slot player:45 before opening table",
      items: [
        item("diamond_pickaxe", 1, 36, 777),
        item("lapis_lazuli", 10, 45, 351),
      ],
      run: (adapter: Awaited<ReturnType<typeof setupWorkstation>>["adapter"]) =>
        adapter.actions.enchant({
          position: ENCHANT_POS,
          expectedBlock: "enchanting_table",
          item: { namespace: "player", slot: 36 },
          lapis: { namespace: "player", slot: 45 },
          destination: { namespace: "player", slot: 36 },
          option: 0,
        }),
      expectedReason: "slot_unavailable",
      expectedMatch: /player slot 45 \(equipped off-hand, holds lapis_lazuli\).*slots 9\.\.44/,
    },
    {
      label: "enchant.operate rejects incompatible armor destination slot player:5 for pickaxe before opening table",
      items: [item("diamond_pickaxe", 1, 36, 777), item("lapis_lazuli", 10, 37, 351)],
      run: (adapter: Awaited<ReturnType<typeof setupWorkstation>>["adapter"]) =>
        adapter.actions.enchant({
          position: ENCHANT_POS,
          expectedBlock: "enchanting_table",
          item: { namespace: "player", slot: 36 },
          lapis: { namespace: "player", slot: 37 },
          destination: { namespace: "player", slot: 5 },
          option: 0,
        }),
      expectedReason: "destination_slot_unavailable",
      expectedMatch: /player slot 5 \(equipped head\).*diamond_pickaxe cannot be equipped in head/,
    },
    {
      label: "enchant.operate rejects worn armor player:6 when 9..44 storage is full without unequipping",
      items: [item("iron_chestplate", 1, 6, 307), ...fullStorage()],
      run: (adapter: Awaited<ReturnType<typeof setupWorkstation>>["adapter"]) =>
        adapter.actions.enchant({
          position: ENCHANT_POS,
          expectedBlock: "enchanting_table",
          item: { namespace: "player", slot: 6 },
          previewOnly: true,
        }),
      expectedReason: "inventory_full",
      expectedMatch: /cannot temporarily unequip iron_chestplate from torso \(player:6\).*no empty slot/,
    },
    {
      label: "enchant.operate rejects already-enchanted worn armor player:6 before unequipping",
      items: [
        item("iron_chestplate", 1, 6, 307, { enchants: [{ name: "protection", lvl: 1 }] }),
        item("lapis_lazuli", 10, 37, 351),
      ],
      run: (adapter: Awaited<ReturnType<typeof setupWorkstation>>["adapter"]) =>
        adapter.actions.enchant({
          position: ENCHANT_POS,
          expectedBlock: "enchanting_table",
          item: { namespace: "player", slot: 6 },
          previewOnly: true,
        }),
      expectedReason: "item_already_enchanted",
      expectedMatch: /iron_chestplate already has enchantments/,
    },
    {
      label: "enchant.operate rejects insufficient lapis before unequipping worn armor player:6",
      items: [item("iron_chestplate", 1, 6, 307), item("lapis_lazuli", 1, 37, 351)],
      run: (adapter: Awaited<ReturnType<typeof setupWorkstation>>["adapter"]) =>
        adapter.actions.enchant({
          position: ENCHANT_POS,
          expectedBlock: "enchanting_table",
          item: { namespace: "player", slot: 6 },
          lapis: { namespace: "player", slot: 37 },
          destination: { namespace: "player", slot: 6 },
          option: 2,
        }),
      expectedReason: "insufficient_lapis",
      expectedMatch: /needs 3 lapis_lazuli/,
    },
    {
      label: "anvil.operate rejects empty offhand second slot player:45 before opening anvil",
      items: [item("diamond_pickaxe", 1, 36, 777)],
      run: (adapter: Awaited<ReturnType<typeof setupWorkstation>>["adapter"]) =>
        adapter.actions.anvil({
          position: ANVIL_POS,
          expectedBlock: "anvil",
          input: { namespace: "player", slot: 36 },
          second: { namespace: "player", slot: 45 },
          destination: { namespace: "player", slot: 36 },
        }),
      expectedReason: "second_slot_empty",
      expectedMatch: /equipped off-hand player:45.*is empty/,
    },
    {
      label: "anvil.operate rejects incompatible armor destination slot player:8 for pickaxe before opening anvil",
      items: [item("diamond_pickaxe", 1, 36, 777)],
      run: (adapter: Awaited<ReturnType<typeof setupWorkstation>>["adapter"]) =>
        adapter.actions.anvil({
          position: ANVIL_POS,
          expectedBlock: "anvil",
          input: { namespace: "player", slot: 36 },
          rename: "Pick",
          destination: { namespace: "player", slot: 8 },
        }),
      expectedReason: "destination_slot_unavailable",
      expectedMatch: /player slot 8 \(equipped feet\).*diamond_pickaxe cannot be equipped in feet/,
    },
    {
      label: "anvil.operate rejects occupied destination player:21 before unequipping worn armor player:6",
      items: [item("iron_chestplate", 1, 6, 307), item("cobblestone", 32, 21, 4)],
      run: (adapter: Awaited<ReturnType<typeof setupWorkstation>>["adapter"]) =>
        adapter.actions.anvil({
          position: ANVIL_POS,
          expectedBlock: "anvil",
          input: { namespace: "player", slot: 6 },
          rename: "Aegis",
          destination: { namespace: "player", slot: 21 },
        }),
      expectedReason: "destination_mismatch",
      expectedMatch: /holds cobblestone x32/,
    },
    {
      label: "anvil.operate rejects stacked offhand second used as destination before unequipping",
      items: [item("iron_chestplate", 1, 36, 307), item("iron_ingot", 4, 45, 265)],
      run: (adapter: Awaited<ReturnType<typeof setupWorkstation>>["adapter"]) =>
        adapter.actions.anvil({
          position: ANVIL_POS,
          expectedBlock: "anvil",
          input: { namespace: "player", slot: 36 },
          second: { namespace: "player", slot: 45 },
          destination: { namespace: "player", slot: 45 },
        }),
      expectedReason: "destination_mismatch",
      expectedMatch: /player:45 holds iron_ingot x4/,
    },
  ]) {
    await t.test(tc.label, async (sub) => {
      const { adapter, bot, cleanup } = await setupWorkstation({
        items: tc.items,
        blocks: [block("enchanting_table", ENCHANT_POS), block("anvil", ANVIL_POS)],
        xpLevel: 30,
      });
      sub.after(cleanup);

      let opened = false;
      const origEnchant = bot.openEnchantmentTable.bind(bot);
      const origAnvil = bot.openAnvil.bind(bot);
      bot.openEnchantmentTable = async (b) => {
        opened = true;
        return origEnchant(b);
      };
      bot.openAnvil = async (b) => {
        opened = true;
        return origAnvil(b);
      };

      const result = await tc.run(adapter);
      assert.equal(result.status, "rejected", `${tc.label}: got ${result.status} (${result.summary})`);
      assert.equal(result.stopReason, tc.expectedReason, tc.label);
      assert.match(result.summary, tc.expectedMatch, tc.label);
      assert.equal(opened, false, `${tc.label}: container window must not be opened`);
      assert.equal(
        bot.calls.some((call) => call.method === "clickWindow"),
        false,
        `${tc.label}: must not click window before preflight passes`
      );
      assert.equal(bot.currentWindow, null, `${tc.label}: no lingering open window`);
    });
  }

  await t.test("enchant.operate and anvil.operate clarify empty window:* input slots to pass player:9..44 or equipped slots", async (sub) => {
    const { adapter, cleanup } = await setupWorkstation({
      items: [item("iron_chestplate", 1, 36, 307), item("lapis_lazuli", 10, 37, 351)],
      blocks: [block("enchanting_table", ENCHANT_POS), block("anvil", ANVIL_POS)],
      xpLevel: 30,
    });
    sub.after(cleanup);

    const enchantRes = await adapter.actions.enchant({
      position: ENCHANT_POS,
      expectedBlock: "enchanting_table",
      item: { namespace: "window", slot: 0 },
      previewOnly: true,
    });
    assert.equal(enchantRes.status, "failed");
    assert.equal(enchantRes.stopReason, "item_slot_empty");
    assert.match(enchantRes.summary, /window:0.*player:9\.\.44/);

    const anvilRes = await adapter.actions.anvil({
      position: ANVIL_POS,
      expectedBlock: "anvil",
      input: { namespace: "window", slot: 0 },
      rename: "Chest",
      previewOnly: true,
    });
    assert.equal(anvilRes.status, "failed");
    assert.equal(anvilRes.stopReason, "input_slot_empty");
    assert.match(anvilRes.summary, /window:0.*player:9\.\.44/);
  });
});

test("enchant.operate and anvil.operate stage worn armor and off-hand slots via empty 9..44 storage and re-equip or report failure honestly", async (t) => {
  await t.test("enchant.operate previews worn iron_chestplate (player:6) and re-equips it", async (sub) => {
    const { adapter, bot, cleanup } = await setupWorkstation({
      items: [item("iron_chestplate", 1, 6, 307)],
      blocks: [block("enchanting_table", ENCHANT_POS)],
      xpLevel: 20,
    });
    sub.after(cleanup);

    const result = await adapter.actions.enchant({
      position: ENCHANT_POS,
      expectedBlock: "enchanting_table",
      item: { namespace: "player", slot: 6 },
      previewOnly: true,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.currentWindow, null);
    assert.equal(bot.inventory.slots[6]?.name, "iron_chestplate");
    assert.equal(bot.inventory.slots[9], null);
    assert.match(result.summary, /re-equipped torso/);
  });

  await t.test("enchant.operate enchants worn iron_chestplate (player:6) and re-equips when destination is player:6", async (sub) => {
    const { adapter, bot, cleanup } = await setupWorkstation({
      items: [item("iron_chestplate", 1, 6, 307), item("lapis_lazuli", 5, 37, 351)],
      blocks: [block("enchanting_table", ENCHANT_POS)],
      xpLevel: 30,
    });
    sub.after(cleanup);

    const result = await adapter.actions.enchant({
      position: ENCHANT_POS,
      expectedBlock: "enchanting_table",
      item: { namespace: "player", slot: 6 },
      lapis: { namespace: "player", slot: 37 },
      destination: { namespace: "player", slot: 6 },
      option: 0,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.currentWindow, null);
    assert.equal(bot.inventory.slots[6]?.name, "iron_chestplate");
    assert.ok((bot.inventory.slots[6]?.enchants?.length ?? 0) > 0, "re-equipped chestplate must carry enchantment");
    assert.equal(bot.inventory.slots[9], null);
    assert.match(result.summary, /re-equipped torso/);
  });

  await t.test("enchant.operate leaves enchanted worn chestplate in player:21 when destination is player:21", async (sub) => {
    const { adapter, bot, cleanup } = await setupWorkstation({
      items: [item("iron_chestplate", 1, 6, 307), item("lapis_lazuli", 5, 37, 351)],
      blocks: [block("enchanting_table", ENCHANT_POS)],
      xpLevel: 30,
    });
    sub.after(cleanup);

    const result = await adapter.actions.enchant({
      position: ENCHANT_POS,
      expectedBlock: "enchanting_table",
      item: { namespace: "player", slot: 6 },
      lapis: { namespace: "player", slot: 37 },
      destination: { namespace: "player", slot: 21 },
      option: 0,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.inventory.slots[6], null, "must honor player:21 destination without re-equipping player:6");
    assert.equal(bot.inventory.slots[21]?.name, "iron_chestplate");
    assert.ok((bot.inventory.slots[21]?.enchants?.length ?? 0) > 0);
    assert.doesNotMatch(result.summary, /re-equipped/);
  });

  await t.test("enchant.operate enchants 1 book from stacked off-hand (player:45) into player:21 and restores remaining books to player:45", async (sub) => {
    const { adapter, bot, cleanup } = await setupWorkstation({
      items: [item("book", 4, 45, 340), item("lapis_lazuli", 5, 37, 351)],
      blocks: [block("enchanting_table", ENCHANT_POS)],
      xpLevel: 20,
    });
    sub.after(cleanup);

    const result = await adapter.actions.enchant({
      position: ENCHANT_POS,
      expectedBlock: "enchanting_table",
      item: { namespace: "player", slot: 45 },
      lapis: { namespace: "player", slot: 37 },
      destination: { namespace: "player", slot: 21 },
      option: 0,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.inventory.slots[21]?.name, "enchanted_book");
    assert.equal(bot.inventory.slots[21]?.count, 1);
    assert.equal(bot.inventory.slots[45]?.name, "book");
    assert.equal(bot.inventory.slots[45]?.count, 3);
    assert.match(result.summary, /re-equipped off-hand/);
  });

  await t.test("enchant.operate enchants carried iron_chestplate (player:36) and equips it into empty player:6", async (sub) => {
    const { adapter, bot, cleanup } = await setupWorkstation({
      items: [item("iron_chestplate", 1, 36, 307), item("lapis_lazuli", 5, 37, 351)],
      blocks: [block("enchanting_table", ENCHANT_POS)],
      xpLevel: 30,
    });
    sub.after(cleanup);

    const result = await adapter.actions.enchant({
      position: ENCHANT_POS,
      expectedBlock: "enchanting_table",
      item: { namespace: "player", slot: 36 },
      lapis: { namespace: "player", slot: 37 },
      destination: { namespace: "player", slot: 6 },
      option: 0,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.inventory.slots[36], null);
    assert.equal(bot.inventory.slots[6]?.name, "iron_chestplate");
    assert.ok((bot.inventory.slots[6]?.enchants?.length ?? 0) > 0);
    assert.match(result.summary, /re-equipped torso/);
  });

  await t.test("anvil.operate renames worn iron_chestplate (player:6) with off-hand second (player:45) and restores/re-equips", async (sub) => {
    const { adapter, bot, cleanup } = await setupWorkstation({
      items: [
        item("iron_chestplate", 1, 6, 307, { durabilityUsed: 100, maxDurability: 240 }),
        item("iron_ingot", 3, 45, 265),
      ],
      blocks: [block("anvil", ANVIL_POS)],
      xpLevel: 20,
    });
    sub.after(cleanup);

    // Preview only first: restores both player:6 and player:45 without spending XP.
    const preview = await adapter.actions.anvil({
      position: ANVIL_POS,
      expectedBlock: "anvil",
      input: { namespace: "player", slot: 6 },
      second: { namespace: "player", slot: 45 },
      rename: "Aegis",
      previewOnly: true,
    });
    assert.equal(preview.status, "completed", preview.summary);
    assert.equal(bot.inventory.slots[6]?.name, "iron_chestplate");
    assert.equal(bot.inventory.slots[45]?.name, "iron_ingot");
    assert.equal(bot.inventory.slots[45]?.count, 3);
    assert.match(preview.summary, /re-equipped torso, off-hand/);

    // Commit: re-equips repaired/renamed chestplate in player:6 and restores leftover ingots (if any) to player:45.
    const committed = await adapter.actions.anvil({
      position: ANVIL_POS,
      expectedBlock: "anvil",
      input: { namespace: "player", slot: 6 },
      second: { namespace: "player", slot: 45 },
      rename: "Aegis",
      destination: { namespace: "player", slot: 6 },
    });
    assert.equal(committed.status, "completed", committed.summary);
    assert.equal(bot.inventory.slots[6]?.name, "iron_chestplate");
    assert.equal(bot.inventory.slots[6]?.customName, "Aegis");
    assert.equal(bot.inventory.slots[9], null);
    assert.equal(bot.inventory.slots[10], null);
    assert.match(committed.summary, /re-equipped torso/);
  });

  await t.test("anvil.operate restores staged worn armor when openAnvil fails", async (sub) => {
    const { adapter, bot, cleanup } = await setupWorkstation({
      items: [item("iron_chestplate", 1, 6, 307)],
      blocks: [block("anvil", ANVIL_POS)],
      xpLevel: 20,
    });
    sub.after(cleanup);

    bot.openAnvil = async () => {
      throw new Error("simulated anvil open failure");
    };

    const result = await adapter.actions.anvil({
      position: ANVIL_POS,
      expectedBlock: "anvil",
      input: { namespace: "player", slot: 6 },
      rename: "Aegis",
      destination: { namespace: "player", slot: 6 },
    });
    assert.equal(result.status, "failed", result.summary);
    assert.equal(bot.inventory.slots[6]?.name, "iron_chestplate", "chestplate must be restored after open failure");
    assert.equal(bot.inventory.slots[9], null);
    assert.match(result.summary, /restored torso/);
  });

  await t.test("anvil.operate reports re_equip_failed and exact storage slot when re-equip fails after workstation commit", async (sub) => {
    const { adapter, bot, cleanup } = await setupWorkstation({
      items: [item("iron_chestplate", 1, 6, 307)],
      blocks: [block("anvil", ANVIL_POS)],
      xpLevel: 20,
    });
    sub.after(cleanup);

    let sawAnvilClose = false;
    const origClose = bot.closeWindow.bind(bot);
    bot.closeWindow = (win) => {
      sawAnvilClose = true;
      return origClose(win);
    };
    const origClick = bot.clickWindow.bind(bot);
    bot.clickWindow = async (slot, button, mode) => {
      if (sawAnvilClose && bot.currentWindow === null) {
        throw new Error("simulated re-equip disconnect");
      }
      return origClick(slot, button, mode);
    };

    const result = await adapter.actions.anvil({
      position: ANVIL_POS,
      expectedBlock: "anvil",
      input: { namespace: "player", slot: 6 },
      rename: "Aegis",
      destination: { namespace: "player", slot: 6 },
    });
    assert.equal(result.status, "failed", result.summary);
    assert.equal(result.stopReason, "re_equip_failed", result.summary);
    assert.equal(bot.inventory.slots[6], null);
    assert.equal(bot.inventory.slots[9]?.name, "iron_chestplate");
    assert.equal(bot.inventory.slots[9]?.customName, "Aegis");
    assert.match(result.summary, /iron_chestplate remains unequipped in player:9 \(not re-equipped to torso player:6\)/);
  });
});
