/**
 * B07 window transactions through the real action runtime and a controlled
 * window transport. The transport simulates the locked SDK's slot/cursor
 * model; the adapter's session, click, confirmation, evidence and cleanup
 * decisions all run as production code.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import type { BaseImplementationIdentity } from "@ludensagent/execution/contracts";

import type {
  MinecraftActionPort,
  MinecraftActionResult,
  MinecraftAdapter,
  MinecraftBaseActionImplementation,
} from "../src/index.ts";
import { summarizeContainerSlots } from "../src/inventory/operations.ts";
import type { MinecraftWindowSnapshot } from "../src/inventory/types.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
  type ActionFakeBot,
  type ActionTransport,
  type FakeItem,
} from "./fixtures/action-owner.ts";

const CHEST = { x: 2, y: 64, z: 0 };
const TABLE = { x: 2, y: 64, z: 0 };
const FURNACE = { x: 2, y: 64, z: 0 };
const ANVIL = { x: 2, y: 64, z: 0 };
const ENCHANT = { x: 2, y: 64, z: 0 };
const VILLAGER = {
  id: 5,
  name: "villager",
  type: "mob",
  isValid: true,
  position: { x: 1.5, y: 64, z: 0.5 },
};

function item(
  name: string,
  count: number,
  slot: number,
  type: number,
  extra: Partial<FakeItem> = {}
): FakeItem {
  return { name, count, slot, type, ...extra };
}

async function setup(
  options: Parameters<typeof createActionTransport>[0],
  adapterOptions: Parameters<typeof createActionAdapter>[1] = {}
): Promise<{
  readonly adapter: MinecraftAdapter;
  readonly bot: ActionFakeBot;
  readonly transport: ActionTransport;
}> {
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    onGround: true,
    ...options,
  });
  const adapter = createActionAdapter(transport, adapterOptions);
  const bot = await startActionAdapter(adapter, transport);
  return { adapter, bot, transport };
}

test("readWindow reports confirmed empty slots and cursor separately", async () => {
  const { adapter, bot } = await setup({
    items: [item("stone", 4, 36, 103)],
  });
  const window = adapter.readWindow();
  assert.equal(window.state, "inventory");
  assert.equal(window.windowType, "minecraft:inventory");
  assert.equal(window.cursorKnown, true);
  assert.equal(window.cursor, null);
  const slot36 = window.playerSlots.find((slot) => slot.slot === 36);
  assert.equal(slot36?.item?.name, "stone");
  assert.equal(slot36?.item?.count, 4);
  assert.equal(window.playerSlots[0]?.item, null);
  bot.currentWindow = null;
  await adapter.shutdown();
});

test("an exact player→container transfer moves only the requested count", async () => {
  const { adapter, bot } = await setup({
    items: [item("stone", 8, 36, 103)],
    blocks: [block("chest", CHEST)],
    containers: { [`${CHEST.x},${CHEST.y},${CHEST.z}`]: Array(27).fill(null) },
  });
  const result = await adapter.actions.transfer({
    source: { namespace: "player", slot: 36 },
    destination: { namespace: "window", slot: 0 },
    count: 3,
    item: { name: "stone" },
    container: { position: CHEST, expectedBlock: "chest" },
    closeContainer: true,
  });
  assert.equal(result.status, "completed");
  assert.equal(result.effectsKnown, true);
  assert.equal(result.window?.after.playerSlots.find((slot) => slot.slot === 36)?.item?.count, 5);
  assert.equal(result.window?.after.slots.find((slot) => slot.slot === 0)?.item?.count, 3);
  assert.deepEqual(result.effectAccounting?.consumed, []);
  assert.equal(result.effectAccounting?.moved[0]?.item, "stone");
  assert.equal(result.effectAccounting?.moved[0]?.delta, -3);
  assert.equal(bot.currentWindow, null);
  const facts = adapter.readContainerFacts();
  assert.equal(facts.length, 1);
  assert.equal(facts[0]?.position.x, CHEST.x);
  assert.equal(facts[0]?.confirmedEmpty, false);
  assert.equal(facts[0]?.slots[0]?.item?.count, 3);
  await adapter.shutdown();
});

test("a transfer that exceeds destination capacity is rejected before any click", async () => {
  const contents = Array(27).fill(null);
  contents[0] = item("stone", 62, 0, 103);
  const { adapter, bot } = await setup({
    items: [item("stone", 8, 36, 103)],
    blocks: [block("chest", CHEST)],
    containers: { [`${CHEST.x},${CHEST.y},${CHEST.z}`]: contents },
  });
  const result = await adapter.actions.transfer({
    source: { namespace: "player", slot: 36 },
    destination: { namespace: "window", slot: 0 },
    count: 3,
    container: { position: CHEST, expectedBlock: "chest" },
  });
  // Opening the container already dispatched a window open (so status is
  // terminal "failed", not pre-dispatch "rejected" or unresolved "unknown"),
  // while no slot click occurred and the container was closed cleanly.
  assert.equal(result.status, "failed");
  assert.equal(result.effectsKnown, true);
  assert.equal(result.stopReason, "destination_capacity");
  assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);
  assert.equal(bot.currentWindow, null);
  await adapter.shutdown();
});

test("a non-empty cursor blocks a transfer before any write", async () => {
  const { adapter, bot } = await setup({
    items: [item("stone", 8, 36, 103)],
    blocks: [block("chest", CHEST)],
  });
  (bot.inventory as { selectedItem: FakeItem | null }).selectedItem = item("dirt", 1, -1, 1);
  const result = await adapter.actions.transfer({
    source: { namespace: "player", slot: 36 },
    destination: { namespace: "window", slot: 0 },
    count: 1,
    container: { position: CHEST, expectedBlock: "chest" },
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "cursor_occupied");
  assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);
  await adapter.shutdown();
});

test("cursor_occupied names a usable recovery click without dispatching it", async (t) => {
  const actions: Record<string, (port: MinecraftActionPort) => Promise<MinecraftActionResult>> = {
    toss: (port) => port.toss({ slot: { namespace: "player", slot: 29 }, count: 1 }),
    transfer: (port) => port.transfer({
      source: { namespace: "player", slot: 29 },
      destination: { namespace: "player", slot: 30 },
      count: 1,
    }),
    merge: (port) => port.merge({
      sources: [{ namespace: "player", slot: 29 }],
      destination: { namespace: "player", slot: 30 },
      item: { name: "oak_planks" },
    }),
    craft: (port) => port.craft({ result: { name: "stick" }, executions: 1 }),
    openFurnace: (port) => port.furnace({ position: FURNACE, steps: [{ kind: "take_output" }] }),
    prepareHeldItem: (port) => port.useItemHold({ item: "shield", inventorySlot: 29, durationMs: 100 }),
  };
  for (const window of ["inventory", "chest"] as const) {
    for (const hasEmptySlot of [true, false]) {
      await t.test(`${window} with ${hasEmptySlot ? "player:44 empty" : "all player slots occupied"}`, async (t) => {
        for (const [name, act] of Object.entries(actions)) {
          await t.test(name, async (t) => {
            const { adapter, bot } = await setup({
              items: Array.from({ length: 36 }, (_, offset) => {
                const slot = 9 + offset;
                return name === "prepareHeldItem" && slot === 29
                  ? item("shield", 1, slot, 102)
                  : item("oak_planks", 64, slot, 100);
              }),
              recipes: [{ inShape: [[{ id: 100 }]], result: { id: 101, count: 4 } }],
              blocks: [block("furnace", FURNACE)],
            });
            t.after(() => adapter.shutdown());
            const active = window === "chest" ? await bot.openBlock(block("chest", CHEST)) : bot.inventory;
            // Chest slot 62 maps to player:44. Leave the inactive inventory view stale.
            if (hasEmptySlot) active.slots[window === "chest" ? 62 : 44] = null;
            else if (window === "chest") bot.inventory.slots[44] = null;
            else active.slots[43] = item("dirt", 1, 43, 3);
            active.selectedItem = item("dirt", 63, -1, 3);
            const previousWrites = bot._client.writes.length;
            const result = await act(adapter.actions);
            assert.equal(result.status, "rejected", result.summary);
            assert.equal(result.stopReason, "cursor_occupied", result.summary);
            assert.match(result.summary, /cursor holds dirt x63/);
            if (hasEmptySlot) {
              assert.ok(
                result.summary.includes('window.click({ slot: { namespace: "player", slot: 44 }, button: 0, mode: 0 })'),
                result.summary
              );
            } else {
              assert.match(result.summary, /no empty player slots \(9\.\.44\)/);
              assert.match(result.summary, /matching partial stack/);
              assert.match(result.summary, /window\.click/);
              assert.match(result.summary, /button 0, mode 0/);
              assert.doesNotMatch(result.summary, /-999/);
            }
            assert.deepEqual(bot._client.writes.slice(previousWrites), []);
            assert.equal(bot.calls.some((call) => call.method === "clickWindow"), false);
            assert.equal(active.selectedItem?.count, 63);
            assert.equal(bot.currentWindow, window === "chest" ? active : null);

            const slot = !hasEmptySlot && window === "chest"
              ? { namespace: "window", slot: 0 } as const
              : { namespace: "player", slot: hasEmptySlot ? 44 : 43 } as const;
            const placed = await adapter.actions.windowClick({ slot, button: 0, mode: 0 });
            assert.equal(placed.status, "completed", placed.summary);
            assert.equal(active.selectedItem, null);
          });
        }
      });
    }
  }
});

test("toss drops exactly the requested count and reports the unobserved ground entity", async () => {
  const { adapter, bot } = await setup({
    items: [item("stone", 8, 36, 103)],
  });
  const result = await adapter.actions.toss({
    slot: { namespace: "player", slot: 36 },
    count: 3,
    item: { name: "stone" },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.window?.after.playerSlots.find((slot) => slot.slot === 36)?.item?.count, 5);
  assert.equal(result.effectAccounting?.consumed[0]?.delta, -3);
  assert.ok(result.diagnostics?.some((line) => /ground entity/.test(line)));
  assert.ok(bot.calls.some((call) => call.method === "clickWindow" && call.args[0] === -999));
  await adapter.shutdown();
});

test("item.toss checks horizontal clearance before dropping a player stack", async (t) => {
  const cell = (x: number, z: number, name = "air", y = 65) => block(name, { x, y, z });
  for (const scenario of [
    {
      name: "faces the open tunnel behind a wall one block west",
      yaw: Math.PI / 2, pitch: 0,
      blocks: [cell(-1, 0, "stone"), cell(1, 0), cell(2, 0)],
      expectedYaw: -Math.PI / 2,
    },
    {
      name: "levels a steep pitch with the shortest turn across the yaw wrap",
      yaw: -Math.PI + 0.1, pitch: -1.2,
      blocks: [cell(0, -1), cell(0, -2), cell(0, 1), cell(0, 2),
        cell(1, 0), cell(2, 0), cell(-1, 0), cell(-2, 0)],
      expectedYaw: Math.PI,
    },
    {
      name: "keeps a clear diagonal gaze at the pitch limit",
      position: { x: 0.8, y: 64, z: 0.2 }, yaw: -Math.PI / 4, pitch: 0.45,
      blocks: [block("fern", { x: 1, y: 65, z: -1 }, { boundingBox: "empty" }),
        cell(2, -2, "cave_air"), cell(-1, 0), cell(-2, 0), cell(-3, 0)],
      expectedYaw: null,
    },
    {
      name: "keeps a clear cardinal gaze on an integer cell boundary",
      position: { x: 0, y: 64, z: 0 }, yaw: Math.PI / 2, pitch: 0,
      blocks: [cell(-1, 0), cell(-2, 0), cell(0, -1), cell(0, -2), cell(0, -3)],
      expectedYaw: null,
    },
    {
      name: "turns past a shorter opening when the second forward cell is solid",
      yaw: 0, pitch: 0,
      blocks: [cell(0, -1), cell(0, -2, "stone"), cell(-1, 0), cell(-2, 0),
        cell(0, 1), cell(0, 2), cell(0, 3)],
      expectedYaw: Math.PI,
    },
    {
      name: "checks one block above the feet when standing on a half block",
      position: { x: 0.8, y: 64.5, z: 0.2 }, yaw: -Math.PI / 4, pitch: 0,
      blocks: [cell(1, -1, "air", 66), cell(2, -2, "air", 66), cell(1, -1, "stone"),
        cell(1, 0), cell(1, 0, "air", 66), cell(2, 0, "void_air", 66)],
      expectedYaw: -Math.PI / 2,
    },
    {
      name: "skips a cardinal candidate whose headY cell is solid on a half block",
      position: { x: 0.5, y: 64.5, z: 0.5 }, yaw: 0, pitch: 0,
      blocks: [
        cell(0, -1, "air", 66), cell(0, -2, "air", 66), cell(0, -1, "stone", 65),
        cell(1, 0, "air", 65), cell(1, 0, "air", 66), cell(2, 0, "air", 66),
      ],
      expectedYaw: -Math.PI / 2,
    },
    {
      name: "warns after a confirmed toss inside four solid walls",
      yaw: 0, pitch: 0,
      blocks: [cell(0, -1, "stone"), cell(0, 1, "stone"), cell(1, 0, "stone"), cell(-1, 0, "stone")],
      expectedYaw: null, enclosed: true,
    },
    {
      name: "an unloaded second cell neither authorizes a turn nor proves enclosure",
      yaw: 0, pitch: 0,
      blocks: [cell(0, -1, "stone"), cell(0, 1, "stone"), cell(-1, 0, "stone"), cell(1, 0)],
      expectedYaw: null,
    },
  ]) {
    await t.test(scenario.name, async (t) => {
      const { adapter, bot } = await setup({
        items: [item("cobblestone", 6, 29, 4)], blocks: scenario.blocks,
        ...(scenario.position && { position: scenario.position }),
      });
      t.after(() => adapter.shutdown());
      bot.entity.yaw = scenario.yaw;
      bot.entity.pitch = scenario.pitch;
      const result = await adapter.actions.toss({
        slot: { namespace: "player", slot: 29 }, count: 6, item: { name: "cobblestone" },
      });
      assert.equal(result.status, "completed", result.summary);
      assert.equal(bot.inventory.slots[29], null);
      assert.match(result.summary, /\(dropped in front of player;/);
      if (scenario.enclosed) {
        assert.ok(result.summary.endsWith(
          "; warning: enclosed space (<2m air clearance in all horizontal directions), drop likely landed near feet and may auto-pickup after ~0.5s"
        ), result.summary);
      } else {
        assert.doesNotMatch(result.summary, /enclosed space/);
      }
      const methods = ["look", "waitForTicks", "clickWindow", "setControlState", "dig", "placeBlock"];
      assert.deepEqual(bot.calls.filter(({ method }) => methods.includes(method)), [
        ...(scenario.expectedYaw === null ? [] : [
          { method: "look", args: [scenario.expectedYaw, 0, true] },
          { method: "waitForTicks", args: [1] },
        ]),
        { method: "clickWindow", args: [29, 0, 0] },
        { method: "clickWindow", args: [-999, 0, 0] },
      ]);
    });
  }
});

const tossFacingWall = {
  items: [item("dirt", 4, 29, 3)],
  blocks: [
    block("stone", { x: 0, y: 65, z: -1 }),
    block("air", { x: 1, y: 65, z: 0 }),
    block("air", { x: 2, y: 65, z: 0 }),
  ],
};

test("item.toss skips gaze assistance for container slots and missing bot capabilities", async (t) => {
  for (const scenario of ["container window", "blockAt", "entity", "look", "non-finite yaw"] as const) {
    await t.test(scenario, async (t) => {
      const { adapter, bot } = await setup({
        ...tossFacingWall,
        containers: { "2,64,0": [item("dirt", 4, 0, 3)] },
      });
      t.after(() => adapter.shutdown());
      if (scenario === "container window") await bot.openBlock(block("chest", CHEST));
      else if (scenario === "non-finite yaw") bot.entity.yaw = NaN;
      else Object.defineProperty(bot, scenario, { value: undefined });
      const slot = scenario === "container window"
        ? { namespace: "window", slot: 0 } as const
        : { namespace: "player", slot: 29 } as const;
      const result = await adapter.actions.toss({ slot, count: 4 });
      assert.equal(result.status, "completed", result.summary);
      assert.doesNotMatch(result.summary, /enclosed space/);
      assert.deepEqual(bot.calls.filter(({ method }) => method === "look" || method === "waitForTicks"), []);
      assert.deepEqual(
        bot.calls.filter(({ method }) => method === "clickWindow").map((call) => call.args),
        [[slot.slot, 0, 0], [-999, 0, 0]]
      );
    });
  }
});

test("item.toss handles failed and interrupted looks before clicking", async (t) => {
  for (const scenario of ["look error", "abort pending look", "cancel as look rejects"] as const) {
    await t.test(scenario, async (t) => {
      const { adapter, bot } = await setup(tossFacingWall);
      t.after(() => adapter.shutdown());
      const controller = new AbortController();
      if (scenario === "look error") bot.lookThrows = true;
      else {
        bot.look = () => {
          if (scenario === "cancel as look rejects") {
            controller.abort();
            throw new Error("look was closed");
          }
          queueMicrotask(() => controller.abort());
          return new Promise<void>(() => {});
        };
      }
      const result = await adapter.actions.toss({
        slot: { namespace: "player", slot: 29 }, count: 4, signal: controller.signal,
      });
      if (scenario === "look error") {
        assert.ok(bot.calls.some(({ method }) => method === "look"));
        assert.equal(result.status, "completed", result.summary);
        assert.equal(bot.inventory.slots[29], null);
      } else {
        assert.equal(result.stopReason, "aborted", result.summary);
        assert.equal(bot.calls.some(({ method }) => method === "clickWindow"), false);
        assert.equal(bot.inventory.slots[29]?.count, 4);
      }
    });
  }
});

test("item.toss honors slot and cursor updates during the turn", async (t) => {
  for (const update of ["replacement item", "occupied cursor", "larger stack"] as const) {
    await t.test(update, async (t) => {
      const { adapter, bot } = await setup(tossFacingWall);
      t.after(() => adapter.shutdown());
      const tick = bot.waitForTicks.bind(bot);
      bot.waitForTicks = async (ticks) => {
        await tick(ticks);
        if (update === "replacement item") bot.inventory.slots[29] = item("diamond", 3, 29, 264);
        if (update === "occupied cursor") bot.inventory.selectedItem = item("diamond", 1, -1, 264);
        if (update === "larger stack") bot.inventory.slots[29] = item("dirt", 7, 29, 3);
      };
      const result = await adapter.actions.toss({ slot: { namespace: "player", slot: 29 }, count: 1 });
      if (update === "larger stack") {
        assert.equal(result.status, "completed", result.summary);
        assert.equal(bot.inventory.slots[29]?.count, 6);
      } else {
        assert.equal(result.stopReason, update === "replacement item" ? "item_mismatch" : "cursor_occupied");
        assert.equal(bot.calls.some(({ method }) => method === "clickWindow"), false);
      }
    });
  }
});

test("item.toss drops one dirt from 64 without ever occupying the cursor", async (t) => {
  const { adapter, bot } = await setup({ items: [item("dirt", 64, 29, 3)] });
  t.after(() => adapter.shutdown());
  const click = bot.clickWindow.bind(bot);
  const cursorCounts: number[] = [];
  bot.clickWindow = async (slot, button, mode) => {
    await click(slot, button, mode);
    if (bot.inventory.selectedItem !== null) cursorCounts.push(bot.inventory.selectedItem.count);
  };

  const result = await adapter.actions.toss({
    slot: { namespace: "player", slot: 29 },
    item: { name: "dirt" },
    count: 1,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(cursorCounts, [], "no click may pick up the source stack");
  assert.equal(result.window?.serverSynced, true);
  assert.equal(result.window?.cursorResidue, null);
  assert.equal(bot.inventory.slots[29]?.count, 63);
  assert.equal(result.effectAccounting?.consumed[0]?.delta, -1);
  const clicks = bot.calls.filter((entry) => entry.method === "clickWindow");
  assert.deepEqual(clicks.map((entry) => entry.args), [[29, 0, 4]]);
});

test("a single-item toss respects the server's slot and cursor readback", async (t) => {
  for (const state of ["source restored", "foreign cursor"] as const) {
    await t.test(state, async (t) => {
      const { adapter, bot } = await setup({
        items: [item("dirt", 64, 29, 3)],
        beforeSync(bot) {
          if (state === "source restored") bot.inventory.slots[29] = item("dirt", 64, 29, 3);
          else bot.inventory.selectedItem = item("stone", 4, -1, 103);
        },
      });
      t.after(() => adapter.shutdown());
      const result = await adapter.actions.toss({ slot: { namespace: "player", slot: 29 }, count: 1 });
      assert.deepEqual(result.effectAccounting?.consumed, []);
      assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 1);
      if (state === "source restored") {
        assert.equal(result.status, "failed", result.summary);
        assert.match(result.summary, /expected remainder.*dirt x64/);
      } else {
        assert.equal(result.status, "unknown", result.summary);
        assert.equal(result.window?.cursorResidue?.name, "stone");
        assert.equal(result.window?.cursorResidue?.count, 4);
        assert.deepEqual(result.effectAccounting?.residual, [{ item: "stone", before: 0, after: 4, delta: 4 }]);
      }
    });
  }
});

test("item.toss checks the server after returning a multi-item remainder", async (t) => {
  for (const response of ["readback failed", "server retained the remainder"] as const) {
    await t.test(response, async (t) => {
      const { adapter, bot } = await setup({
        items: [item("dirt", 64, 29, 3)],
        beforeSync(bot) {
          if (bot.inventory.slots[29]?.count !== 62) return;
          if (response === "readback failed") throw new Error("return readback unavailable");
          bot.inventory.slots[29] = null;
          bot.inventory.selectedItem = item("dirt", 62, -1, 3);
        },
      });
      t.after(() => adapter.shutdown());
      const result = await adapter.actions.toss({ slot: { namespace: "player", slot: 29 }, count: 2 });

      assert.equal(result.status, "unknown", result.summary);
      assert.equal(result.stopReason, "toss_unconfirmed");
      assert.equal(result.effectsKnown, false);
      assert.deepEqual(result.effectAccounting?.consumed, []);
      assert.equal(result.window?.serverSynced, response === "server retained the remainder");
      if (response === "server retained the remainder") {
        assert.equal(result.window?.cursorResidue?.count, 62);
        assert.match(result.summary, /cursor still holds dirt x62/);
      }
      const sourceClicks = bot.calls.filter((call) => call.method === "clickWindow" && call.args[0] === 29);
      assert.equal(sourceClicks.length, 2, "only the pickup and one return may touch the source slot");
    });
  }
});

test("craft executes a fixed recipe and consumes only the placed materials", async () => {
  const { adapter } = await setup({
    items: [item("oak_planks", 4, 36, 100)],
    recipes: [
      {
        inShape: [[{ id: 100 }]],
        result: { id: 101, count: 4 },
      },
    ],
  });
  const result = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 2,
    destination: { namespace: "player", slot: 37 },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.window?.after.playerSlots.find((slot) => slot.slot === 37)?.item?.count, 8);
  assert.equal(result.window?.after.playerSlots.find((slot) => slot.slot === 36)?.item?.count, 2);
  assert.equal(result.effectAccounting?.consumed[0]?.item, "oak_planks");
  assert.equal(result.effectAccounting?.consumed[0]?.delta, -2);
  assert.equal(result.effectAccounting?.produced[0]?.delta, 8);
  await adapter.shutdown();
});

test("craft batches same-source clicks and scales click budget for 16 executions of a 6-slot 3x3 recipe", async () => {
  const { adapter, bot } = await setup({
    blocks: [block("crafting_table", TABLE)],
    items: [item("oak_planks", 64, 36, 100), item("oak_planks", 32, 37, 100)],
    recipes: [
      {
        inShape: [
          [{ id: 100 }, { id: 100 }, { id: 100 }],
          [{ id: 100 }, { id: 100 }, { id: 100 }],
        ],
        result: { id: 101, count: 4 },
        requiresTable: true,
      },
    ],
  });
  const result = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 16,
    table: { position: TABLE, expectedBlock: "crafting_table" },
    destination: { namespace: "player", slot: 38 },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.stopReason, null);
  assert.equal(result.window?.after.cursor, null);
  assert.equal(result.window?.after.playerSlots.find((slot) => slot.slot === 38)?.item?.count, 64);
  assert.equal(result.effectAccounting?.consumed[0]?.item, "oak_planks");
  assert.equal(result.effectAccounting?.consumed[0]?.delta, -96);
  assert.equal(result.effectAccounting?.produced[0]?.delta, 64);
  const clicks = bot.calls.filter((call) => call.method === "clickWindow").length;
  // Unbatched 6-slot placement would take ~320 clicks (and previously aborted at 6/16 on the 128-click cap).
  assert.ok(clicks <= 180, `expected batched same-source crafting to use <=180 clicks, got ${clicks}`);
  await adapter.shutdown();
});

test("craft rejects a recipe whose material is not authorized", async () => {
  const { adapter, bot } = await setup({
    items: [item("oak_planks", 4, 36, 100)],
    recipes: [
      {
        inShape: [[{ id: 100 }]],
        result: { id: 101, count: 4 },
      },
    ],
  });
  const result = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 1,
    materials: [{ name: "birch_planks" }],
    destination: { namespace: "player", slot: 37 },
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "recipe_not_found");
  assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);
  await adapter.shutdown();
});

test("craft rejects recipe selection before closing an open window", async (t) => {
  const recipe = { inShape: [[{ id: 100 }]], result: { id: 101, count: 4 }, requiresTable: false };
  for (const [reason, available, known] of [
    ["insufficient_material", [], [recipe]],
    ["crafting_table_required", [], [{ ...recipe, requiresTable: true }]],
    ["recipe_not_found", [], []],
    ["ambiguous_recipe", [recipe, { ...recipe, inShape: [[{ id: 103 }]] }], []],
    ["recipe_mismatch", [recipe], []],
  ] as const) {
    await t.test(reason, async (caseTest) => {
      const { adapter, bot } = await setup({});
      caseTest.after(() => adapter.shutdown());
      const openWindow = await bot.openBlock(block("chest", CHEST));
      const previousWrites = bot._client.writes.length;
      bot.recipesFor = () => available;
      Object.assign(bot, {
        recipesAll: (_id: number, _metadata: number | null, table: unknown) =>
          known.filter((candidate) => !candidate.requiresTable || table),
      });
      const result = await adapter.actions.craft({
        result: { name: "stick" },
        executions: 1,
        ...(reason === "recipe_mismatch" ? { recipeFingerprint: "absent" } : {}),
      });
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, reason);
      assert.equal(result.sdkOutcome, "not_invoked");
      assert.equal(result.effectsKnown, true);
      assert.equal(bot.currentWindow, openWindow);
      assert.deepEqual(bot._client.writes.slice(previousWrites), []);
    });
  }
});

test("craft reports each ingredient shortage in the authorized source slots", async (t) => {
  const { adapter, bot } = await setup({
    items: [item("stick", 1, 36, 101), item("coal", 2, 37, 111), item("stick", 8, 38, 101)],
    recipes: [{ inShape: [[{ id: 111 }], [{ id: 101 }]], result: { id: 50, count: 4 } }],
  });
  t.after(() => adapter.shutdown());
  bot.registry.itemsByName.torch = { id: 50 };
  bot.registry.items[111] = { name: "coal" };
  for (const coalName of ["coal", "item#111"]) {
    if (coalName === "item#111") delete bot.registry.items[111];
    const result = await adapter.actions.craft({
      result: { name: "torch" },
      executions: 3,
      sourceSlots: [{ namespace: "player", slot: 36 }, { namespace: "player", slot: 37 }],
    });
    assert.equal(result.stopReason, "insufficient_material", result.summary);
    assert.ok(result.summary.includes(`missing 1x ${coalName} (have 2, need 3), 2x stick (have 1, need 3) for torch`), result.summary);
    assert.equal(result.sdkOutcome, "not_invoked");
  }
});

test("furnace wait_output checks the physical minimum for the missing output", async (t) => {
  for (const [workstation, inOutput, timeoutMs, minimumMs, feasible] of [
    ["furnace", 0, 30_000, 150_000, false],
    ["blast_furnace", 8, 30_000, 35_000, false],
    ["smoker", 8, 30_000, 35_000, false],
    ["furnace", 12, 30_000, 30_000, true],
    ["blast_furnace", 9, 30_000, 30_000, true],
    ["smoker", 15, 1_000, 0, true],
    ["furnace", 16, 1, 0, true],
  ] as const) {
    await t.test(`${workstation} with ${inOutput} ready and ${timeoutMs}ms`, async () => {
      const { adapter, bot } = await setup({ blocks: [block(workstation, FURNACE)] });
      const outputName = workstation === "smoker" ? "cooked_cod" : "iron_ingot";
      const open = bot.openBlock.bind(bot);
      let timer: NodeJS.Timeout | undefined;
      bot.openBlock = async (target) => {
        const window = await open(target);
        if (inOutput > 0) window.slots[2] = item(outputName, inOutput, 2, 112);
        timer = setTimeout(() => { window.slots[2] = item(outputName, 16, 2, 112); }, 75);
        return window;
      };
      const result = await adapter.actions.furnace({
        expectedBlock: workstation,
        position: FURNACE,
        steps: [{ kind: "wait_output", item: { name: outputName, count: 16 }, count: 16, timeoutMs }],
      });
      clearTimeout(timer);
      await adapter.shutdown();
      if (feasible) {
        assert.equal(result.status, "completed", result.summary);
      } else {
        assert.equal(result.stopReason, "furnace_wait_too_short", result.summary);
        assert.ok(result.summary.includes(`at least ${minimumMs}ms`), result.summary);
        assert.ok(result.summary.includes(`timeoutMs=${timeoutMs}`), result.summary);
      }
    });
  }
});

test("furnace output waits use the station rate and honor explicit short polls", async (t) => {
  for (const [station, readyAt, defaultMs, secondsPerItem] of [
    ["furnace", 50_000, 57_500, 10],
    ["blast_furnace", 31_000, 32_500, 5],
    ["smoker", 31_000, 32_500, 5],
  ] as const) {
    await t.test(station, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      const { adapter, bot } = await setup({ blocks: [block(station, FURNACE)] }, { now: () => Date.now() });
      t.after(() => adapter.shutdown());
      const target = { position: FURNACE, expectedBlock: station };
      const waiting = adapter.actions.furnace({ ...target, steps: [{ kind: "wait_output", count: 5 }] });
      await nextTurn();
      t.mock.timers.tick(readyAt);
      await nextTurn();
      assert.ok(bot.currentWindow, `wait must stay open at ${readyAt}ms`);
      bot.currentWindow.slots[2] = item("iron_ingot", 5, 2, 112);
      t.mock.timers.tick(20);
      const ready = await waiting;
      assert.equal(ready.status, "completed", ready.summary);
      assert.equal(ready.window?.after.slots.find((slot) => slot.slot === 2)?.item?.count, 5);

      const polling = adapter.actions.furnace({
        ...target,
        steps: [{ kind: "wait_output", count: 5, timeoutMs: 25 }],
      });
      await nextTurn();
      t.mock.timers.tick(25);
      const poll = await polling;
      assert.equal(poll.stopReason, "furnace_output_timeout", poll.summary);
      assert.ok(poll.summary.includes(`${station} smelts ~1 item per ${secondsPerItem}s (pass timeoutMs >= ${defaultMs} for count=5)`), poll.summary);
    });
  }
});

test("a furnace action budgets for successive waits, including a count inferred from take_output", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { adapter, bot } = await setup({ blocks: [block("furnace", FURNACE)] }, { now: () => Date.now() });
  t.after(() => adapter.shutdown());
  const action = adapter.actions.furnace({
    position: FURNACE,
    steps: [
      { kind: "wait_output" },
      { kind: "take_output", count: 5 },
      { kind: "wait_output", timeoutMs: 40_000 },
    ],
  });
  await nextTurn();
  t.mock.timers.tick(50_000);
  await nextTurn();
  assert.ok(bot.currentWindow, "the inferred five-item wait must still be active at 50s");
  bot.currentWindow.slots[2] = item("iron_ingot", 5, 2, 112);
  t.mock.timers.tick(20);
  await nextTurn();
  t.mock.timers.tick(35_000);
  await nextTurn();
  assert.ok(bot.currentWindow, "the second wait must still be active at 85s");
  assert.equal(bot.currentWindow.slots[2], null, "the first five ingots were collected");
  bot.currentWindow.slots[2] = item("iron_ingot", 1, 2, 112);
  t.mock.timers.tick(20);
  const result = await action;
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.window?.after.slots.find((slot) => slot.slot === 2)?.item?.count, 1);
});

test("furnace waits end at the explicit action deadline or the 120s cap", async (t) => {
  for (const [label, timeoutMs, deadline] of [
    ["caller deadline", 1_000, 1_000],
    ["combined waits exceed the action cap", undefined, 120_000],
  ] as const) {
    await t.test(label, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      const { adapter, bot } = await setup({ blocks: [block("furnace", FURNACE)] }, { now: () => Date.now() });
      t.after(() => adapter.shutdown());
      const expectedStopAt = Date.now() + deadline;
      const action = adapter.actions.furnace({
        position: FURNACE, timeoutMs,
        steps: [{ kind: "wait_output", timeoutMs: 100_000 }, { kind: "wait_output", count: 2, timeoutMs: 100_000 }],
      });
      await nextTurn();
      t.mock.timers.tick(deadline / 2);
      await nextTurn();
      assert.ok(bot.currentWindow);
      bot.currentWindow.slots[2] = item("iron_ingot", 1, 2, 112);
      t.mock.timers.tick(20);
      await nextTurn();
      t.mock.timers.tick(deadline / 2 - 21);
      await nextTurn();
      assert.ok(bot.currentWindow, "the authorized wait can continue up to its deadline");
      t.mock.timers.tick(1);
      await nextTurn();
      assert.equal(bot.currentWindow, null, "the action must stop at its deadline");
      const result = await action;
      assert.notEqual(result.status, "completed");
      assert.equal(result.returnedAt, expectedStopAt);
    });
  }
});

test("an invalid wait_output timeout is rejected before opening the furnace", async (t) => {
  const { adapter, bot } = await setup({ blocks: [block("furnace", FURNACE)] });
  t.after(() => adapter.shutdown());
  for (const timeoutMs of [0, 1.5, 120_001, NaN]) {
    const result = await adapter.actions.furnace({
      position: FURNACE, steps: [{ kind: "wait_output", timeoutMs }],
    });
    assert.equal(result.stopReason, "invalid_input", `timeoutMs=${timeoutMs}: ${result.summary}`);
    assert.match(result.summary, /wait_output timeoutMs must be between 1 and 120000/);
    assert.equal(result.sdkOutcome, "not_invoked");
  }
  assert.equal(bot.calls.some(({ method }) => method === "openBlock"), false);
});

test("furnace wait_output reports the stack blocking an explicit output request", async (t) => {
  const { adapter, bot } = await setup({ blocks: [block("furnace", FURNACE)] });
  t.after(() => adapter.shutdown());
  const open = bot.openBlock.bind(bot);
  bot.openBlock = async (target) => {
    const window = await open(target);
    window.slots[0] = item("raw_copper", 27, 0, 113);
    window.slots[1] = item("coal", 8, 1, 111);
    window.slots[2] = item("iron_ingot", 4, 2, 112);
    return window;
  };

  const result = await adapter.actions.furnace({
    position: FURNACE,
    steps: [{ kind: "wait_output", item: { name: "copper_ingot" }, timeoutMs: 25 }],
  });
  assert.equal(result.stopReason, "furnace_output_occupied", result.summary);
  assert.match(result.summary, /window:2.*iron_ingot x4.*blocks smelting copper_ingot.*take_output/);
});

test("furnace wait_output without an item requires new output after put_input", async (t) => {
  for (const row of [
    { name: "unchanged output times out", count: 1, timeoutMs: 25, change: null, reason: "furnace_output_timeout" },
    { name: "unchanged output does not reduce the physical minimum", count: 5, timeoutMs: 30_000, change: null, reason: "furnace_wait_too_short" },
    { name: "growth of an existing compatible stack satisfies the wait", count: 5, timeoutMs: 45_000, change: "growth", reason: "completed" },
    { name: "a new item satisfies the wait", count: 5, timeoutMs: 45_000, change: "replacement", reason: "completed" },
  ]) {
    await t.test(row.name, async (t) => {
      const { adapter, bot } = await setup({
        items: [item("raw_iron", 5, 36, 110), item("coal", 3, 37, 111)],
        blocks: [block("furnace", FURNACE)],
      });
      t.after(() => adapter.shutdown());
      const open = bot.openBlock.bind(bot);
      let timer: NodeJS.Timeout | undefined;
      bot.openBlock = async (target) => {
        const window = await open(target);
        window.slots[2] = row.change === "growth"
          ? item("iron_ingot", 16, 2, 112)
          : item("copper_ingot", 16, 2, 113);
        if (row.change !== null) {
          timer = setTimeout(() => {
            window.slots[2] = item("iron_ingot", row.change === "growth" ? 17 : 5, 2, 112);
          }, 75);
        }
        return window;
      };
      t.after(() => clearTimeout(timer));
      const result = await adapter.actions.furnace({
        position: FURNACE,
        steps: [
          { kind: "put_input", item: { name: "raw_iron" }, count: 5 },
          { kind: "put_fuel", item: { name: "coal" }, count: 3 },
          { kind: "wait_output", count: row.count, timeoutMs: row.timeoutMs },
        ],
      });
      if (row.reason === "completed") {
        assert.equal(result.status, "completed", result.summary);
        assert.equal(result.window?.after.slots.find((slot) => slot.slot === 2)?.item?.count, row.change === "growth" ? 17 : 5);
      } else {
        assert.equal(result.stopReason, row.reason, result.summary);
        if (row.reason === "furnace_output_timeout") {
          assert.match(result.summary, /input: raw_iron x5, fuel: coal x3, output: copper_ingot x16/);
          assert.match(result.summary, /window:2.*blocks smelting.*take_output/);
        }
      }
    });
  }
});

test("INC-066: furnace_output_timeout reports factual slot blockers and never blames empty window:2", async (t) => {
  const cases = [
    {
      label: "empty input, empty fuel, and empty output omits fuel-empty and false window:2 blame",
      putInput: false,
      putFuel: false,
      preexistingOutput: null as ReturnType<typeof item> | null,
      expectMatch: /input: empty, fuel: empty, output: empty/,
      forbidMatch: /window:2.*blocks smelting|fuel slot \(window:1\) is empty/,
    },
    {
      label: "empty fuel and empty output reports fuel-empty note without false window:2 blame",
      putInput: true,
      putFuel: false,
      preexistingOutput: null as ReturnType<typeof item> | null,
      expectMatch: /input: raw_iron x4, fuel: empty, output: empty.*fuel slot \(window:1\) is empty/,
      forbidMatch: /window:2.*blocks smelting/,
    },
    {
      label: "loaded fuel and empty output omits both fuel-empty and false window:2 blame",
      putInput: true,
      putFuel: true,
      preexistingOutput: null as ReturnType<typeof item> | null,
      expectMatch: /input: raw_iron x4, fuel: coal x2, output: empty/,
      forbidMatch: /window:2.*blocks smelting|fuel slot \(window:1\) is empty/,
    },
    {
      label: "occupied output reports actual window:2 item blocker",
      putInput: true,
      putFuel: true,
      preexistingOutput: item("copper_ingot", 3, 2, 113),
      expectMatch: /Output slot window:2 holds copper_ingot x3 \(a different item in window:2 blocks smelting.*take_output/,
      forbidMatch: /fuel slot \(window:1\) is empty/,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const { adapter, bot } = await setup({
        items: [item("raw_iron", 4, 36, 110), item("coal", 2, 37, 111)],
        blocks: [block("furnace", FURNACE)],
      });
      t.after(() => adapter.shutdown());
      if (row.preexistingOutput !== null) {
        const open = bot.openBlock.bind(bot);
        bot.openBlock = async (target) => {
          const window = await open(target);
          window.slots[2] = row.preexistingOutput;
          return window;
        };
      }
      const result = await adapter.actions.furnace({
        position: FURNACE,
        steps: [
          ...(row.putInput ? [{ kind: "put_input" as const, item: { name: "raw_iron" }, count: 4 }] : []),
          ...(row.putFuel ? [{ kind: "put_fuel" as const, item: { name: "coal" }, count: 2 }] : []),
          { kind: "wait_output", count: 1, timeoutMs: 25 },
        ],
      });
      assert.equal(result.stopReason, "furnace_output_timeout", `${row.label}: ${result.summary}`);
      assert.match(result.summary, row.expectMatch, `${row.label}: ${result.summary}`);
      assert.doesNotMatch(result.summary, row.forbidMatch, `${row.label}: ${result.summary}`);
    });
  }
});

test("furnace puts exact input and fuel, then takes the observed output", async () => {
  const { adapter, bot } = await setup({
    items: [item("iron_ore", 2, 36, 110), item("coal", 2, 37, 111)],
    blocks: [block("furnace", FURNACE)],
  });
  const smelt = setTimeout(() => {
    const window = bot.currentWindow;
    if (window === null) return;
    window.slots[0] = null;
    window.slots[1] = { name: "coal", count: 1, slot: 1, type: 111 };
    window.slots[2] = { name: "iron_ingot", count: 2, slot: 2, type: 112 };
  }, 400);
  const result = await adapter.actions.furnace({
    position: FURNACE,
    expectedBlock: "furnace",
    steps: [
      {
        kind: "put_input",
        source: { namespace: "player", slot: 36 },
        count: 2,
        item: { name: "iron_ore" },
      },
      {
        kind: "put_fuel",
        source: { namespace: "player", slot: 37 },
        count: 1,
        item: { name: "coal" },
      },
      { kind: "wait_output", item: { name: "iron_ingot" }, count: 2, timeoutMs: 10_000 },
      {
        kind: "take_output",
        destination: { namespace: "player", slot: 38 },
        count: 2,
      },
    ],
  });
  clearTimeout(smelt);
  assert.equal(
    result.status,
    "completed",
    JSON.stringify({
      stop: result.stopReason,
      sdk: result.sdkOutcome,
      diagnostics: result.diagnostics,
      summary: result.summary,
      before: result.window?.before.slots.slice(0, 4),
      after: result.window?.after.slots.slice(0, 4),
    })
  );
  assert.equal(result.window?.after.playerSlots.find((slot) => slot.slot === 38)?.item?.name, "iron_ingot");
  assert.equal(result.window?.after.playerSlots.find((slot) => slot.slot === 38)?.item?.count, 2);
  await adapter.shutdown();
});

test("trade executes the selected offer for villagers and wandering traders", async (t) => {
  for (const [name, entityType] of [
    ["villager", 108],
    ["wandering_trader", 110],
    ["Minecraft:Wandering_Trader", 110],
  ] as const) {
    await t.test(name, async (t) => {
      const trader = { ...VILLAGER, name, entityType };
      const { adapter, bot } = await setup({
        entities: [trader],
        items: [item("emerald", 4, 36, 105)],
        tradeOffers: [{
          inputItem1: item("emerald", 2, 0, 105),
          outputItem: item("sand", 3, 2, 106),
          hasItem2: false,
        }],
      });
      t.after(() => adapter.shutdown());
      await bot.openEntity(trader);

      const result = await adapter.actions.trade({
        entityId: trader.id,
        expectedName: name,
        offerIndex: 0,
        times: 2,
        expectedOffer: {
          input: { name: "emerald", count: 2 },
          output: { name: "sand", count: 3 },
        },
      });

      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(result.effectAccounting?.consumed, [
        { item: "emerald", before: 4, after: 0, delta: -4 },
      ]);
      assert.deepEqual(result.effectAccounting?.produced, [
        { item: "sand", before: 0, after: 6, delta: 6 },
      ]);
      assert.equal(bot.currentWindow, null);
      assert.equal(trader.entityType, entityType);
      assert.equal(bot.entities[trader.id]?.entityType, entityType);
    });
  }
});

test("trade binds the live offer, price and uses before selecting it", async (t) => {
  const offer = {
    inputItem1: item("snowball", 2, 0, 102),
    inputItem2: item("stone", 1, 1, 103),
    outputItem: item("stick", 3, 2, 101),
    hasItem2: true,
    realPrice: 2,
    nbTradeUses: 0,
    maximumNbTradeUses: 12,
    tradeDisabled: false,
  };
  const { adapter } = await setup({
    items: [item("snowball", 4, 36, 102), item("stone", 2, 37, 103)],
    entities: [VILLAGER],
    tradeOffers: [offer],
  });
  t.after(() => adapter.shutdown());
  const request = {
    entityId: VILLAGER.id,
    expectedName: "villager",
    offerIndex: 0,
    times: 2,
    expectedOffer: {
      input: { name: "snowball", count: 2 },
      second: { name: "stone", count: 1 },
      output: { name: "stick", count: 3 },
      price: 2,
    },
  };
  const result = await adapter.actions.trade(request);
  assert.equal(result.status, "completed");
  const after = result.window?.after.playerSlots ?? [];
  assert.equal(after.find((slot) => slot.item?.name === "snowball")?.item, undefined);
  assert.equal(after.find((slot) => slot.item?.name === "stick")?.item?.count, 6);
  assert.deepEqual(result.effectAccounting?.consumed, [
    { item: "snowball", before: 4, after: 0, delta: -4 },
    { item: "stone", before: 2, after: 0, delta: -2 },
  ]);

  const next = await setup({
    items: [item("snowball", 4, 36, 102)],
    entities: [VILLAGER],
    tradeOffers: [offer],
  });
  t.after(() => next.adapter.shutdown());
  const second = await next.adapter.actions.trade({
    ...request,
    expectedOffer: { ...request.expectedOffer, price: 1 },
  });
  assert.equal(second.status, "failed", second.summary);
  assert.equal(second.stopReason, "offer_changed");
  assert.equal(second.effectsKnown, true);
  assert.match(second.summary, /#0 snowball x2 \+ stone x1 -> stick x3 \(0\/12 uses\)/);
  assert.equal(next.bot._client.writes.some(({ name }) => name === "select_trade"), false);
  assert.equal(next.bot.currentWindow, null);
});

test("trade matches the effective price and any authorized base count", async (t) => {
  const cases = [
    { label: "effective count only", realPrice: 20, count: 20, spent: 20 },
    { label: "base count with explicit price", realPrice: 20, count: 24, price: 20, spent: 20 },
    { label: "effective count with explicit price", realPrice: 28, count: 28, price: 28, spent: 28 },
    { label: "explicit price only", realPrice: 28, price: 28, spent: 28 },
    { label: "unapproved price increase", realPrice: 28, count: 24 },
    { label: "unmatched count with explicit price", realPrice: 28, count: 20, price: 28 },
  ];
  for (const { label, realPrice, count, price, spent } of cases) {
    await t.test(label, async (t) => {
      const { adapter, bot } = await setup({
        items: [item("paper", 40, 36, 105)],
        entities: [VILLAGER],
        tradeOffers: [{
          inputItem1: item("paper", 24, 0, 105),
          outputItem: item("emerald", 1, 2, 106),
          realPrice,
        }],
      });
      t.after(() => adapter.shutdown());

      const result = await adapter.actions.trade({
        entityId: VILLAGER.id,
        offerIndex: 0,
        times: 1,
        expectedOffer: {
          input: { name: "paper", count },
          output: { name: "emerald", count: 1 },
          price,
        },
      });

      assert.equal(result.effectsKnown, true, result.summary);
      assert.equal(bot.currentWindow, null);
      if (spent === undefined) {
        assert.equal(result.status, "failed", result.summary);
        assert.equal(result.stopReason, "offer_changed");
        assert.match(result.summary, /#0 paper x28 \(base 24\) -> emerald x1/);
        assert.equal(bot._client.writes.some(({ name }) => name === "select_trade"), false);
        assert.equal(bot.inventory.slots[36]?.count, 40);
      } else {
        assert.equal(result.status, "completed", result.summary);
        assert.equal(result.effectAccounting?.consumed[0]?.delta, -spent);
        assert.equal(result.effectAccounting?.produced[0]?.delta, 1);
      }
    });
  }
});

test("trade reports live offers and skips selection when pre-trade verification fails", async (t) => {
  const second = { name: "stick", count: 3 };
  const secondItem = item("stick", 3, 1, 101);
  const liveOffer = /#0 paper x2 -> emerald x1/;
  const secondOffer = /#0 paper x2 \+ stick x3 -> emerald x1/;
  const unreadable = /offers: unreadable/;
  const cases = [
    { label: "missing index", offerIndex: 1, reason: "offer_missing", summary: liveOffer },
    { label: "unreadable input", offer: { inputItem1: null }, reason: "offer_unreadable", summary: unreadable },
    { label: "unreadable output", offer: { outputItem: null }, reason: "offer_unreadable", summary: unreadable },
    { label: "required second input unreadable", offer: { hasItem2: true }, reason: "offer_unreadable", summary: unreadable },
    { label: "nonpositive price", offer: { realPrice: 0 }, reason: "offer_unreadable", summary: unreadable },
    { label: "first input identity mismatch", expected: { input: { name: "sand" } }, reason: "offer_changed", summary: liveOffer },
    { label: "output count mismatch", expected: { output: { name: "emerald", count: 2 } }, reason: "offer_changed", summary: liveOffer },
    { label: "authorized second input missing", expected: { second }, reason: "offer_changed", summary: liveOffer },
    {
      label: "second input count mismatch",
      offer: { hasItem2: true, inputItem2: secondItem },
      expected: { second: { name: "stick", count: 2 } },
      reason: "offer_changed",
      summary: secondOffer,
    },
    {
      label: "unauthorized second input",
      offer: { hasItem2: true, inputItem2: secondItem },
      reason: "offer_changed",
      summary: /not authorized in expectedOffer.second.*\+ stick x3/,
      secondStock: 3,
    },
    {
      label: "unauthorized second input without flag",
      offer: { inputItem2: secondItem },
      reason: "offer_changed",
      summary: /not authorized in expectedOffer.second.*\+ stick x3/,
      secondStock: 3,
    },
    { label: "disabled offer", offer: { tradeDisabled: true }, reason: "offer_disabled", summary: /#0 paper x2.*disabled/ },
    { label: "exhausted uses", offer: { nbTradeUses: 12 }, reason: "offer_uses_exhausted", summary: /#0 paper x2.*12\/12 uses/ },
    { label: "insufficient first input", firstStock: 1, reason: "insufficient_item", summary: /fewer than 2 paper.*#0 paper x2/ },
    {
      label: "insufficient second input",
      offer: { hasItem2: true, inputItem2: secondItem },
      expected: { second },
      reason: "insufficient_item",
      summary: /fewer than 3 stick.*\+ stick x3/,
    },
  ];

  for (const { label, offer, offerIndex = 0, expected, firstStock = 2, secondStock, reason, summary } of cases) {
    await t.test(label, async (t) => {
      const { adapter, bot } = await setup({
        entities: [VILLAGER],
        items: [
          item("paper", firstStock, 36, 105),
          ...(secondStock === undefined ? [] : [item("stick", secondStock, 37, 101)]),
        ],
        tradeOffers: [{
          inputItem1: item("paper", 2, 0, 105),
          outputItem: item("emerald", 1, 2, 106),
          nbTradeUses: 0,
          maximumNbTradeUses: 12,
          ...offer,
        }],
      });
      t.after(() => adapter.shutdown());

      const result = await adapter.actions.trade({
        entityId: VILLAGER.id,
        offerIndex,
        times: 1,
        expectedOffer: {
          input: { name: "paper", count: 2 },
          output: { name: "emerald", count: 1 },
          ...expected,
        },
      });

      assert.equal(result.status, "failed", result.summary);
      assert.equal(result.stopReason, reason);
      assert.equal(result.effectsKnown, true);
      assert.equal(result.sdkOutcome, "returned");
      assert.equal(result.observedOutcome, "not_observed");
      assert.equal(result.attribution, "not_observed");
      assert.match(result.summary, summary);
      assert.ok(result.diagnostics?.includes(result.summary));
      assert.equal(bot._client.writes.some(({ name }) => name === "select_trade" || name === "window_click"), false);
      assert.equal(bot.currentWindow, null);
      assert.equal(bot.inventory.slots[36]?.count, firstStock);
      assert.equal(bot.inventory.slots[37]?.count, secondStock);
    });
  }
});

test("trade checks transport support before closing the current window", async (t) => {
  for (const [method, summary] of [
    ["openVillager", "the transport cannot open a merchant window"],
    ["trade", "the transport cannot execute a trade"],
  ] as const) {
    await t.test(method, async (t) => {
      const { adapter, bot } = await setup({ entities: [VILLAGER] });
      t.after(() => adapter.shutdown());
      const window = await bot.openEntity(VILLAGER);
      const writes = bot._client.writes.length;
      Object.defineProperty(bot, method, { value: undefined });

      const result = await adapter.actions.trade({
        entityId: VILLAGER.id,
        offerIndex: 0,
        times: 1,
        expectedOffer: { input: { name: "paper" }, output: { name: "emerald" } },
      });

      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, "unsupported");
      assert.equal(result.summary, summary);
      assert.equal(bot._client.writes.length, writes);
      assert.equal(bot.currentWindow, window);
    });
  }
});

test("trade reports window availability and unconfirmed cleanup before selection", async (t) => {
  const cases = [
    { label: "opener returns without a window", open: "empty", reason: "window_unavailable", closed: true, known: true },
    { label: "opener times out without a window", open: "timeout", reason: "window_unavailable", closed: true, known: true },
    { label: "unreadable result with a closable window", open: "unreadable", reason: "window_unavailable", closed: true, known: true },
    { label: "unreadable result with unconfirmed close", open: "unreadable", reason: "window_unavailable", closed: false, known: false },
    { label: "unreadable result with an occupied cursor", open: "unreadable", occupied: true, reason: "window_unavailable", closed: false, known: false },
    { label: "unexpected empty window", type: "minecraft:anvil", reason: "unexpected_window", closed: true, known: true },
    { label: "unexpected window with unconfirmed close", type: "minecraft:anvil", reason: "unexpected_window", closed: false, known: false },
    { label: "unexpected window with an occupied cursor", type: "minecraft:anvil", occupied: true, reason: "unexpected_window", closed: false, known: false },
    { label: "unexpected window with undefined selectedItem", type: "minecraft:anvil", omitSelectedItem: true, reason: "unexpected_window", closed: true, known: true },
    { label: "merchant with an occupied cursor", occupied: true, reason: "offer_missing", closed: false, known: false },
    { label: "merchant with unconfirmed close", reason: "offer_missing", closed: false, known: false },
  ];
  for (const { label, open, type, occupied, omitSelectedItem, reason, closed, known } of cases) {
    await t.test(label, async (t) => {
      const { adapter, bot } = await setup({ entities: [VILLAGER] });
      t.after(() => adapter.shutdown());
      t.mock.method(bot, "openVillager", async () => {
        if (open === "timeout") return new Promise<never>(() => {});
        if (open === "empty") return null;
        const window = await bot.openEntity(VILLAGER);
        if (type !== undefined) window.type = type;
        if (occupied) window.selectedItem = item("stick", 1, -1, 101);
        if (omitSelectedItem) delete (window as { selectedItem?: unknown }).selectedItem;
        return open === "unreadable" ? false : window;
      });
      if (!closed && !occupied) t.mock.method(bot, "closeWindow", () => {});

      const result = await adapter.actions.trade({
        entityId: VILLAGER.id,
        offerIndex: 0,
        times: 1,
        expectedOffer: { input: { name: "paper" }, output: { name: "emerald" } },
      });

      assert.equal(result.status, known ? "failed" : "unknown", result.summary);
      assert.equal(result.stopReason, reason, result.summary);
      assert.equal(result.effectsKnown, known);
      assert.equal(bot.currentWindow === null, closed);
      if (occupied) {
        assert.equal(bot.currentWindow?.selectedItem?.name, "stick");
        assert.equal(bot._client.writes.some(({ name }) => name === "close_window"), false);
      }
      assert.equal(bot._client.writes.some(({ name }) => name === "select_trade" || name === "window_click"), false);
      if (reason === "window_unavailable") {
        assert.match(result.summary, /the merchant window did not open/);
      } else if (reason === "unexpected_window") {
        assert.match(result.summary, /merchant window type is minecraft:anvil/);
      } else {
        assert.match(result.summary, /offers: none/);
        assert.equal(result.window?.serverSynced, false);
        assert.equal(result.window?.after.cursor?.name, occupied ? "stick" : undefined);
      }
      assert.ok(result.diagnostics?.includes(result.summary));
    });
  }
});

test("anvil rename verifies the result identity and XP readback", async () => {
  const { adapter } = await setup({
    items: [item("stone", 1, 36, 103)],
    blocks: [block("anvil", ANVIL)],
  });
  const result = await adapter.actions.anvil({
    position: ANVIL,
    expectedBlock: "anvil",
    input: { namespace: "player", slot: 36 },
    rename: "Renamed",
    destination: { namespace: "player", slot: 37 },
    expectedResult: { name: "stone", customName: "Renamed" },
  });
  assert.equal(result.status, "completed");
  assert.equal(
    result.window?.after.playerSlots.find((slot) => slot.slot === 37)?.item?.customName,
    "Renamed"
  );
  await adapter.shutdown();
});

test("enchant applies the chosen option and consumes lapis and XP", async () => {
  const { adapter } = await setup({
    items: [
      item("stone", 1, 36, 103),
      item("lapis_lazuli", 3, 37, 104),
    ],
    blocks: [block("enchanting_table", ENCHANT)],
  });
  const result = await adapter.actions.enchant({
    position: ENCHANT,
    expectedBlock: "enchanting_table",
    item: { namespace: "player", slot: 36 },
    lapis: { namespace: "player", slot: 37 },
    option: 1,
    destination: { namespace: "player", slot: 38 },
    expectedEnchantment: "sharpness",
    maxXpLevels: 10,
  });
  assert.equal(result.status, "completed");
  assert.ok(
    result.window?.after.playerSlots
      .find((slot) => slot.slot === 38)
      ?.item?.enchants?.includes("sharpness")
  );
  await adapter.shutdown();
});

test("a window that closes after a click is not reported as a zero-effect rejection", async () => {
  const { adapter, bot } = await setup({
    items: [item("stone", 8, 36, 103)],
    blocks: [block("chest", CHEST)],
    containers: { [`${CHEST.x},${CHEST.y},${CHEST.z}`]: Array(27).fill(null) },
  });
  const original = bot.clickWindow.bind(bot);
  let clicks = 0;
  bot.clickWindow = async (slot, button, mode) => {
    clicks += 1;
    await original(slot, button, mode);
    if (clicks === 1) {
      // A second window replaces the transaction's window before the next click.
      bot.currentWindow = null;
    }
  };
  const result = await adapter.actions.transfer({
    source: { namespace: "player", slot: 36 },
    destination: { namespace: "window", slot: 0 },
    count: 2,
    container: { position: CHEST, expectedBlock: "chest" },
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.effectsKnown, false);
  assert.notEqual(result.sdkOutcome, "not_invoked");
  assert.ok(result.diagnostics?.some((line) => /interrupted|after a write/.test(line)));
  await adapter.shutdown();
});

test("a transfer through the normal L4 port records movement, not consumption", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b07-window-port-"));
  const identity: BaseImplementationIdentity = {
    registrationId: "reg.b07.window",
    providerRegistrationRevision: "rev.b07",
    bindingKey: "binding.b07.window",
    implementationId: "impl.minecraft.transfer",
    implementationVersion: "1.0.0",
  };
  let adapter: MinecraftAdapter | null = null;
  const base: MinecraftBaseActionImplementation = {
    identity,
    declareEffects: () => [],
    async invoke() {
      return adapter!.actions.transfer({
        source: { namespace: "player", slot: 36 },
        destination: { namespace: "window", slot: 0 },
        count: 1,
        item: { name: "stone" },
        container: { position: CHEST, expectedBlock: "chest" },
        closeContainer: true,
      });
    },
  };
  const { adapter: created } = await setup(
    {
      items: [item("stone", 4, 36, 103)],
      blocks: [block("chest", CHEST)],
    },
    {
      worldIdentity: "world.b07",
      worldGeneration: "gen-1",
      operationLedger: { directory },
      baseImplementations: [base],
    }
  );
  adapter = created;
  const port = adapter.getSkillAdapterPort({ portId: "p:b07", scopeId: "s" });
  const implementation = await port.getBaseImplementation(identity);
  assert.ok(implementation);
  const result = await implementation.invoke({
    operationId: "op-window-transfer",
    implementation: identity,
    inputs: {},
    reservedEffects: [],
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(result.consumedEffects, []);
  const lookup = await port.getOperationStatus?.("op-window-transfer");
  assert.equal(lookup?.status, "known");
  await adapter.shutdown();
  await rm(directory, { recursive: true, force: true });
});

test("a transfer whose server sync throws is unknown, not completed", async () => {
  const { adapter } = await setup({
    items: [item("stone", 8, 36, 103)],
    blocks: [block("chest", CHEST)],
    containers: { [`${CHEST.x},${CHEST.y},${CHEST.z}`]: Array(27).fill(null) },
    failSync: true,
  });
  const result = await adapter.actions.transfer({
    source: { namespace: "player", slot: 36 },
    destination: { namespace: "window", slot: 0 },
    count: 3,
    item: { name: "stone" },
    container: { position: CHEST, expectedBlock: "chest" },
  });
  assert.notEqual(result.status, "completed");
  assert.equal(result.status, "unknown");
  assert.equal(result.effectsKnown, false);
  assert.equal(result.observedOutcome, "unknown");
  assert.equal(result.stopReason, "transfer_sync_unconfirmed");
  await adapter.shutdown();
});

test("a full-stack transfer accepts a confirmed empty source slot", async () => {
  const { adapter } = await setup({
    items: [item("stone", 4, 36, 103)],
    blocks: [block("chest", CHEST)],
    containers: { [`${CHEST.x},${CHEST.y},${CHEST.z}`]: Array(27).fill(null) },
  });
  const result = await adapter.actions.transfer({
    source: { namespace: "player", slot: 36 },
    destination: { namespace: "window", slot: 0 },
    count: 4,
    item: { name: "stone" },
    container: { position: CHEST, expectedBlock: "chest" },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.effectsKnown, true);
  assert.equal(
    result.window?.after.playerSlots.find((slot) => slot.slot === 36)?.item,
    null
  );
  assert.equal(result.window?.after.slots.find((slot) => slot.slot === 0)?.item?.count, 4);
  await adapter.shutdown();
});

test("a craft rollback in the server readback is not a confirmed consumption", async () => {
  const { adapter } = await setup({
    items: [item("oak_planks", 4, 36, 100)],
    recipes: [
      {
        inShape: [[{ id: 100 }]],
        result: { id: 101, count: 4 },
      },
    ],
    beforeSync: (bot) => {
      bot.inventory.slots[36] = item("oak_planks", 4, 36, 100);
      bot.inventory.slots[37] = null;
    },
  });
  const result = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 2,
    destination: { namespace: "player", slot: 37 },
  });
  assert.notEqual(result.status, "completed");
  assert.equal(result.status, "partial");
  assert.equal(result.effectsKnown, false);
  assert.equal(result.observedOutcome, "unknown");
  assert.equal(result.stopReason, "craft_readback_mismatch");
  assert.equal(result.effectAccounting?.consumed[0]?.delta, 0);
  assert.equal(result.effectAccounting?.produced[0]?.delta, 0);
  await adapter.shutdown();
});

test("a craft leaving grid residue reports residual, not consumption", async () => {
  const { adapter } = await setup({
    items: [item("oak_planks", 4, 36, 100)],
    recipes: [
      {
        inShape: [[{ id: 100 }]],
        result: { id: 101, count: 4 },
      },
    ],
    beforeSync: (bot) => {
      bot.inventory.slots[36] = item("oak_planks", 4, 36, 100);
      bot.inventory.slots[37] = null;
      bot.inventory.slots[1] = item("oak_planks", 2, 1, 100);
    },
  });
  const result = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 2,
    destination: { namespace: "player", slot: 37 },
  });
  assert.equal(result.status, "partial");
  assert.equal(result.effectsKnown, false);
  assert.equal(result.stopReason, "craft_grid_residue");
  assert.equal(result.effectAccounting?.consumed[0]?.delta, 0);
  assert.equal(result.effectAccounting?.residual[0]?.item, "oak_planks");
  assert.equal(result.effectAccounting?.residual[0]?.delta, 2);
  await adapter.shutdown();
});

test("shaped non-square recipes map rows into 2x2 and 3x3 crafting grids", async () => {
  const { adapter, bot } = await setup({
    items: [item("oak_planks", 8, 36, 100)],
    recipes: [
      {
        inShape: [[{ id: 100 }], [{ id: 100 }]],
        result: { id: 101, count: 4 },
      },
    ],
  });
  const result2x2 = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 1,
    destination: { namespace: "player", slot: 37 },
  });
  assert.equal(result2x2.status, "completed", result2x2.summary);
  const placedSlots2x2 = result2x2.window?.clicks
    .filter((click) => click.button === 1)
    .map((click) => click.slot);
  assert.deepEqual(placedSlots2x2, [1, 3]);
  assert.equal(bot.inventory.slots[37]?.name, "stick");
  assert.equal(bot.inventory.slots[37]?.count, 4);
  await adapter.shutdown();

  const { adapter: tableAdapter } = await setup({
    items: [item("oak_planks", 8, 36, 100), item("stick", 4, 38, 101)],
    blocks: [block("crafting_table", CHEST)],
    containers: {
      [`${CHEST.x},${CHEST.y},${CHEST.z}`]: Array(10).fill(null),
    },
    recipes: [
      {
        inShape: [
          [{ id: 100 }, { id: 100 }],
          [{ id: 100 }, { id: 101 }],
          [{ id: -1 }, { id: 101 }],
        ],
        result: { id: 103, count: 1 },
        requiresTable: true,
      },
    ],
  });
  const result3x3 = await tableAdapter.actions.craft({
    result: { name: "stone" },
    executions: 1,
    table: { position: CHEST, expectedBlock: "crafting_table" },
    destination: { namespace: "player", slot: 37 },
  });
  assert.equal(result3x3.status, "completed", result3x3.summary);
  // Verify exact 2x3 shape mapped into 3x3 row stride: (0,0)=1, (0,1)=2, (1,0)=4, (1,1)=5, (2,1)=8.
  const placedSlots3x3 = result3x3.window?.clicks
    .filter((click) => click.button === 1)
    .map((click) => click.slot);
  assert.deepEqual(placedSlots3x3, [1, 2, 4, 5, 8]);
  await tableAdapter.shutdown();
});

test("craft rejects crafting result, grid, and armor destination slots before clicking", async () => {
  const { adapter } = await setup({
    items: [item("oak_planks", 4, 36, 100)],
    recipes: [
      {
        inShape: [[{ id: 100 }]],
        result: { id: 101, count: 4 },
      },
    ],
  });
  for (const badSlot of [0, 1, 4, 5, 8]) {
    const result = await adapter.actions.craft({
      result: { name: "stick" },
      executions: 1,
      destination: { namespace: "player", slot: badSlot },
    });
    assert.equal(result.status, "rejected", `slot ${badSlot}`);
    assert.equal(result.stopReason, "destination_slot_unavailable", `slot ${badSlot}`);
    assert.equal(result.window, undefined, `slot ${badSlot} should not click`);
  }
  await adapter.shutdown();
});

test("transfer closes an already-open container window when closeContainer is true and falls back to lazy _syncWindow", async () => {
  const { adapter, bot } = await setup({
    items: [item("stone", 4, 36, 103)],
    blocks: [block("chest", CHEST)],
    containers: { [`${CHEST.x},${CHEST.y},${CHEST.z}`]: Array(27).fill(null) },
  });
  // Simulate Mineflayer's lazy `_syncWindow` without synchronous `syncWindow`.
  const lazyBot = bot as unknown as {
    syncWindow?: (window: unknown) => Promise<void>;
    _syncWindow?: (window: unknown) => Promise<void>;
  };
  lazyBot._syncWindow = lazyBot.syncWindow;
  delete lazyBot.syncWindow;

  const first = await adapter.actions.transfer({
    source: { namespace: "player", slot: 36 },
    destination: { namespace: "window", slot: 0 },
    count: 2,
    item: { name: "stone" },
    container: { position: CHEST, expectedBlock: "chest" },
  });
  assert.equal(first.status, "completed", first.summary);
  assert.ok(bot.currentWindow !== null);

  const second = await adapter.actions.transfer({
    source: { namespace: "window", slot: 0 },
    destination: { namespace: "player", slot: 37 },
    count: 2,
    item: { name: "stone" },
    closeContainer: true,
  });
  assert.equal(second.status, "completed", second.summary);
  assert.equal(bot.currentWindow, null);
  await adapter.shutdown();
});

test("failed 3x3 craft closes its opened crafting table so later 2x2 craft does not hit window_already_open", async () => {
  const { adapter, bot } = await setup({
    items: [item("oak_planks", 4, 36, 100)],
    blocks: [block("crafting_table", CHEST)],
    containers: {
      [`${CHEST.x},${CHEST.y},${CHEST.z}`]: Array(10).fill(null),
    },
    recipes: [
      {
        inShape: [[{ id: 100 }], [{ id: 100 }]],
        result: { id: 101, count: 4 },
      },
    ],
  });

  // Trigger a post-open rejection (destination_mismatch) AFTER opening the 3x3 table.
  // Because no grid click occurred and the crafting table is closed cleanly,
  // executeCraft reports terminal status="failed" (effectsKnown=true) instead of
  // leaking an unresolved "unknown" status into P6.
  const failedTableCraft = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 1,
    table: { position: CHEST, expectedBlock: "crafting_table" },
    destination: { namespace: "player", slot: 36 },
  });
  assert.equal(failedTableCraft.status, "failed");
  assert.equal(failedTableCraft.effectsKnown, true);
  assert.equal(failedTableCraft.stopReason, "destination_mismatch");
  assert.match(failedTableCraft.summary, /empty player slots:/);
  assert.equal(bot.currentWindow, null, "crafting table must be closed after pre-dispatch rejection");

  // Offhand slot 45 is rejected in 2x2 craft instead of attempting an invalid click.
  const offhandRejected = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 1,
    destination: { namespace: "player", slot: 45 },
  });
  assert.equal(offhandRejected.status, "rejected");
  assert.equal(offhandRejected.stopReason, "destination_slot_unavailable");

  // Subsequent 2x2 craft succeeds cleanly without window_already_open.
  const craft2x2 = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 1,
    destination: { namespace: "player", slot: 37 },
  });
  assert.equal(craft2x2.status, "completed", craft2x2.summary);
  await adapter.shutdown();
});

test("stale open container window with empty cursor is closed cleanly before furnace or 2x2 craft, while cursor_occupied still rejects", async () => {
  const { adapter, bot } = await setup({
    items: [
      item("oak_planks", 4, 36, 100),
      item("iron_ore", 2, 37, 110),
      item("coal", 2, 38, 111),
    ],
    blocks: [block("furnace", FURNACE)],
    recipes: [
      {
        inShape: [[{ id: 100 }]],
        result: { id: 101, count: 4 },
      },
    ],
  });

  // Simulate a stale open container window (opened earlier via openBlock) with
  // an empty cursor.
  await bot.openBlock(block("furnace", FURNACE));
  assert.ok(bot.currentWindow !== null);

  // 1) 2x2 craft cleanly closes the stale window and completes.
  const craftRes = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 1,
  });
  assert.equal(craftRes.status, "completed", craftRes.summary);
  assert.equal(bot.currentWindow, null);

  // 2) Leave a stale open window again, then operate furnace with omitted
  // expectedBlock, source, destination, count, and timeoutMs.
  await bot.openBlock(block("furnace", FURNACE));
  assert.ok(bot.currentWindow !== null);

  const smelt = setTimeout(() => {
    const win = bot.currentWindow;
    if (win === null) return;
    win.slots[0] = null;
    win.slots[1] = { name: "coal", count: 1, slot: 1, type: 111 };
    win.slots[2] = { name: "iron_ingot", count: 2, slot: 2, type: 112 };
  }, 300);

  const furnaceRes = await adapter.actions.furnace({
    position: FURNACE,
    steps: [
      { kind: "put_input", count: 2, item: { name: "iron_ore" } },
      { kind: "put_fuel", count: 1, item: { name: "coal" } },
      { kind: "wait_output", item: { name: "iron_ingot" }, count: 2 },
      { kind: "take_output" },
    ],
  });
  clearTimeout(smelt);
  assert.equal(furnaceRes.status, "completed", furnaceRes.summary);
  assert.equal(
    furnaceRes.window?.after.playerSlots.find((s) => s.item?.name === "iron_ingot")?.item?.count,
    2
  );
  assert.equal(bot.currentWindow, null);

  // 3) If the stale open window's cursor holds an item, opening or 2x2 craft
  // must still reject with cursor_occupied (never silently drop cursor items).
  bot.currentWindow = {
    id: 101,
    type: "minecraft:generic_9x3",
    title: "Chest",
    slots: Array(63).fill(null),
    inventoryStart: 27,
    inventoryEnd: 63,
    hotbarStart: 54,
    selectedItem: item("coal", 1, -1, 111),
  } as unknown as ActionFakeBot["currentWindow"];

  const blockedCraft = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 1,
  });
  assert.equal(blockedCraft.status, "rejected");
  assert.equal(blockedCraft.stopReason, "cursor_occupied");

  const blockedFurnace = await adapter.actions.furnace({
    position: FURNACE,
    steps: [{ kind: "take_output" }],
  });
  assert.equal(blockedFurnace.status, "rejected");
  assert.equal(blockedFurnace.stopReason, "cursor_occupied");

  await adapter.shutdown();
});

test("craft respects maxStackSize=1 for non-stackable tools across multiple executions", async () => {
  const { adapter, bot } = await setup({
    items: [item("oak_planks", 8, 36, 100)],
    recipes: [
      {
        inShape: [[{ id: 100 }]],
        result: { id: 101, count: 1 },
      },
    ],
  });
  // Mark item 101 as non-stackable (stackSize: 1), like a pickaxe or sword.
  (bot.registry.items as Record<number, { name: string; stackSize?: number }>)[101] = {
    name: "stick",
    stackSize: 1,
  };

  // Explicit single destination for executions=2 must reject before clicking.
  const rejected = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 2,
    destination: { namespace: "player", slot: 37 },
  });
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.stopReason, "destination_capacity");
  assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);

  // Omitted destination spreads executions=2 cleanly across two distinct empty slots.
  const crafted = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 2,
  });
  assert.equal(crafted.status, "completed", crafted.summary);
  assert.equal(crafted.window?.cursorResidue, null);
  const stickSlots = (crafted.window?.after.playerSlots ?? []).filter(
    (s) => s.item?.name === "stick"
  );
  assert.equal(stickSlots.length, 2, "must allocate 2 distinct slots for stackSize=1");
  assert.equal(stickSlots[0]?.item?.count, 1);
  assert.equal(stickSlots[1]?.item?.count, 1);

  await adapter.shutdown();
});

test("2x2 craft insufficient_material returns terminal rejected/failed (never unknown), and multi-execution craft tracks cumulative exhaustion across split stacks", async () => {
  const { adapter, bot } = await setup({
    items: [
      item("oak_planks", 1, 36, 100),
      item("oak_planks", 3, 37, 100),
    ],
    recipes: [
      {
        inShape: [[{ id: 100 }], [{ id: 100 }]],
        result: { id: 101, count: 4 },
      },
    ],
  });

  // 1) Clean 2x2 grid + insufficient materials must reject cleanly (never unknown).
  const cleanInsufficient = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 3,
  });
  assert.equal(cleanInsufficient.status, "rejected");
  assert.equal(cleanInsufficient.stopReason, "insufficient_material");
  assert.match(cleanInsufficient.summary, /missing 2x oak_planks \(have 4, need 6\) for stick/);

  // 2) Stale 2x2 grid residue cleared before insufficient_material must still
  // return terminal failed (effectsKnown=true), never unresolved unknown.
  bot.inventory.slots[1] = item("coal", 1, 1, 111);
  const residueInsufficient = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 3,
  });
  assert.equal(residueInsufficient.status, "failed");
  assert.equal(residueInsufficient.effectsKnown, true);
  assert.equal(residueInsufficient.stopReason, "insufficient_material");
  assert.equal(bot.inventory.slots[1], null, "stale 2x2 grid residue must be returned");

  // 3) Multi-execution craft consuming across split stacks (1 in slot 36 + 3 in
  // slot 37 = 4 planks for 2 stick crafts) must track cumulative usage across
  // executions instead of trying to pick up from the exhausted slot 36 again.
  const multiSplit = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 2,
  });
  assert.equal(multiSplit.status, "completed", multiSplit.summary);
  assert.equal(bot.inventory.slots[36], null);
  assert.equal(bot.inventory.slots[37], null);
  const sticks = (multiSplit.window?.after.playerSlots ?? []).reduce(
    (sum, s) => sum + (s.item?.name === "stick" ? s.item.count : 0),
    0
  );
  assert.equal(sticks, 8);

  await adapter.shutdown();
});

test("furnace put_input/put_fuel accepts echoed item.count matching step.count on a larger stack and reports exact counts on true mismatch", async () => {
  const { adapter, bot } = await setup({
    items: [
      item("raw_iron", 3, 36, 110),
      item("coal", 4, 37, 111),
    ],
    blocks: [block("furnace", FURNACE)],
  });

  // Echoing `{ count: 1, item: { name: "coal", count: 1 } }` against a stack
  // of 4 coal in slot 37 must succeed instead of failing source_item_mismatch.
  const putRes = await adapter.actions.furnace({
    position: FURNACE,
    steps: [
      {
        kind: "put_input",
        count: 1,
        item: { name: "raw_iron", count: 1 },
        source: { namespace: "player", slot: 36 },
      },
      {
        kind: "put_fuel",
        count: 1,
        item: { name: "coal", count: 1 },
        source: { namespace: "player", slot: 37 },
      },
    ],
  });
  assert.equal(putRes.status, "completed", putRes.summary);

  // A genuine item mismatch on an explicit slot reports exact observed/expected
  // counts and mentions omitting source.
  const mismatch = await adapter.actions.furnace({
    position: FURNACE,
    steps: [
      {
        kind: "put_fuel",
        count: 1,
        item: { name: "coal" },
        source: { namespace: "player", slot: 36 },
      },
    ],
  });
  assert.equal(mismatch.status, "partial");
  assert.equal(mismatch.stopReason, "source_item_mismatch");
  assert.match(mismatch.summary, /raw_iron x2/);
  assert.match(mismatch.summary, /omit source/i);

  await adapter.shutdown();
});

test("craft insufficient_material reports up to 3 deduplicated recipe alternatives", async () => {
  const { adapter, bot } = await setup({
    items: [item("oak_log", 2, 36, 17)],
    blocks: [block("furnace", FURNACE)],
  });
  bot.registry.itemsByName["coal"] = { id: 263 };
  bot.registry.itemsByName["charcoal"] = { id: 264 };
  bot.registry.itemsByName["blaze_powder"] = { id: 377 };
  bot.registry.itemsByName["glowstone_dust"] = { id: 348 };
  bot.registry.itemsByName["stick"] = { id: 280 };
  bot.registry.itemsByName["torch"] = { id: 50 };
  bot.registry.items[263] = { name: "coal" };
  bot.registry.items[264] = { name: "charcoal" };
  bot.registry.items[377] = { name: "blaze_powder" };
  bot.registry.items[348] = { name: "glowstone_dust" };
  bot.registry.items[280] = { name: "stick" };
  bot.registry.items[50] = { name: "torch" };
  const torchRecipes = [
    {
      result: { id: 50, count: 4, metadata: null },
      inShape: [[{ id: 263, count: 1 }], [{ id: 280, count: 1 }]],
      requiresTable: false,
    },
    // Duplicate of the first recipe (must be deduplicated).
    {
      result: { id: 50, count: 4, metadata: null },
      inShape: [[{ id: 263, count: 1 }], [{ id: 280, count: 1 }]],
      requiresTable: false,
    },
    {
      result: { id: 50, count: 4, metadata: null },
      inShape: [[{ id: 264, count: 1 }], [{ id: 280, count: 1 }]],
      requiresTable: false,
    },
    {
      result: { id: 50, count: 4, metadata: null },
      inShape: [[{ id: 377, count: 1 }], [{ id: 280, count: 1 }]],
      requiresTable: false,
    },
    // Fourth distinct alternative (must be capped at 3).
    {
      result: { id: 50, count: 4, metadata: null },
      inShape: [[{ id: 348, count: 1 }], [{ id: 280, count: 1 }]],
      requiresTable: false,
    },
  ];
  bot.recipesFor = () => [];
  (
    bot as unknown as { recipesAll: (itemId: number) => readonly unknown[] }
  ).recipesAll = (itemId: number) => (itemId === 50 ? torchRecipes : []);

  const craftMissing = await adapter.actions.craft({
    result: { name: "torch", count: 4 },
    executions: 1,
  });
  assert.equal(craftMissing.status, "rejected");
  assert.equal(craftMissing.stopReason, "insufficient_material");
  assert.match(
    craftMissing.summary,
    /1x coal, 1x stick OR 1x charcoal, 1x stick OR 1x blaze_powder, 1x stick$/
  );
  assert.doesNotMatch(craftMissing.summary, /glowstone_dust/);

  await adapter.shutdown();
});

test("craft lists primary ingredient combinations before dye recolors", async (t) => {
  for (const [resultName, dye, family, primary, primarySummary] of [
    ["white_bed", "white_dye", "bed", [["white_wool", 3], ["oak_planks", 3]], "3x white_wool, 3x oak_planks"],
    ["light_blue_stained_glass_pane", "light_blue_dye", "stained_glass_pane", [["glass_pane", 8], ["light_blue_dye", 1]], "8x glass_pane, 1x light_blue_dye"],
  ] as const) {
    await t.test(resultName, async (caseTest) => {
      const { adapter, bot } = await setup({ blocks: [block("crafting_table", TABLE)] });
      caseTest.after(() => adapter.shutdown());
      const variants = ["black", "blue", "brown"].map((color) => `${color}_${family}`);
      const names = new Set([resultName, dye, ...variants, ...primary.map(([name]) => name)]);
      [...names].forEach((name, index) => {
        bot.registry.itemsByName[name] = { id: 200 + index };
        bot.registry.items[200 + index] = { name };
      });
      const recipe = (inputs: readonly (readonly [string, number])[]) => ({
        result: { id: bot.registry.itemsByName[resultName].id, count: 1 },
        ingredients: inputs.map(([name, count]) => ({ id: bot.registry.itemsByName[name].id, count: -count })),
      });
      const recolors = variants.map((variant) => recipe([[dye, 1], [variant, 1]]));
      const reversedDuplicate = recipe([[variants[0], 1], [dye, 1]]);
      Object.assign(bot, {
        recipesAll: () => [recolors[0], reversedDuplicate, ...recolors.slice(1), recipe(primary)],
      });
      const result = await adapter.actions.craft({
        result: { name: resultName }, executions: 1,
        table: { position: TABLE, expectedBlock: "crafting_table" },
      });
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, "insufficient_material");
      const hints = result.summary.split("recipe requires ")[1]?.split(" OR ");
      assert.deepEqual(hints, [primarySummary, `1x ${dye}, 1x ${variants[0]}`, `1x ${dye}, 1x ${variants[1]}`]);
    });
  }
});

test("furnace wait_output infers compatible take_output count while keeping explicit count and item guard authoritative", async (t) => {
  const { adapter, bot } = await setup({
    items: [item("oak_log", 2, 36, 17)],
    blocks: [block("furnace", FURNACE)],
  });

  // Case 1: omitted wait_output.count infers immediate compatible take_output.count (2).
  const t1 = setTimeout(() => {
    if (bot.currentWindow !== null) {
      bot.currentWindow.slots[2] = item("charcoal", 1, 2, 264);
    }
  }, 30);
  const t2 = setTimeout(() => {
    if (bot.currentWindow !== null) {
      bot.currentWindow.slots[2] = item("charcoal", 2, 2, 264);
    }
  }, 110);
  const smelted = await adapter.actions.furnace({
    position: FURNACE,
    steps: [
      { kind: "wait_output", timeoutMs: 10_000 },
      { kind: "take_output", count: 2 },
    ],
  });
  clearTimeout(t1);
  clearTimeout(t2);
  assert.equal(smelted.status, "completed", smelted.summary);
  const charcoalCount = (smelted.window?.after.playerSlots ?? []).reduce(
    (sum, s) => sum + (s.item?.name === "charcoal" ? s.item.count : 0),
    0
  );
  assert.equal(charcoalCount, 2);

  // Case 2: explicit wait_output.count=1 stays authoritative (wakes at 1; take_output count=2 fails insufficient_item).
  const t3 = setTimeout(() => {
    if (bot.currentWindow !== null) {
      bot.currentWindow.slots[2] = item("charcoal", 1, 2, 264);
    }
  }, 30);
  const explicitWait = await adapter.actions.furnace({
    position: FURNACE,
    steps: [
      { kind: "wait_output", count: 1, timeoutMs: 2_000 },
      { kind: "take_output", count: 2 },
    ],
  });
  clearTimeout(t3);
  assert.equal(explicitWait.status, "partial");
  assert.equal(explicitWait.stopReason, "insufficient_item");

  // Case 3: incompatible item names between wait_output and take_output do not infer count (defaults to 1).
  const t4 = setTimeout(() => {
    if (bot.currentWindow !== null) {
      bot.currentWindow.slots[2] = item("charcoal", 1, 2, 264);
    }
  }, 30);
  const mismatchedItem = await adapter.actions.furnace({
    position: FURNACE,
    steps: [
      { kind: "wait_output", item: { name: "charcoal" }, timeoutMs: 2_000 },
      { kind: "take_output", item: { name: "iron_ingot" }, count: 2 },
    ],
  });
  clearTimeout(t4);
  assert.equal(mismatchedItem.status, "partial");
  assert.equal(mismatchedItem.stopReason, "furnace_output_mismatch");

  await adapter.shutdown();
});

test("station failures report nearby observations without opening or changing a target", async (t) => {
  const wrong = { x: 2, y: 64, z: 0 };
  const far = { x: 8, y: 64, z: 0 };
  for (const [label, station, reason, nearby] of [
    ["missing table", "crafting_table", "crafting_table_required", "close"],
    ["wrong table", "crafting_table", "target_mismatch", "close"],
    ["wrong chest", "chest", "target_mismatch", "close"],
    ["overhead chest within eye radius", "chest", "target_mismatch", "overhead"],
    ["chest outside search radius", "chest", "target_mismatch", "none"],
    ["distant table", "crafting_table", "out_of_reach", "close"],
    ["distant chest", "chest", "out_of_reach", "close"],
  ] as const) {
    await t.test(label, async (t) => {
      const { adapter, bot } = await setup({
        items: [item("oak_planks", 1, 36, 100)],
        blocks: [
          block("air", wrong), block(station, far), block(station, { x: 5, y: 65, z: 5 }),
          ...(nearby === "close"
            ? [block(station, { x: 0, y: 63, z: 0 }), block(station, { x: 0, y: 65, z: 1 })]
            : nearby === "overhead"
              ? [block(station, { x: 0, y: 71, z: 0 })]
              : []),
        ],
      });
      t.after(() => adapter.shutdown());
      const position = reason === "out_of_reach" ? far : wrong;
      const tableRecipe = { inShape: [[{ id: 100 }]], result: { id: 101, count: 4 }, requiresTable: true };
      bot.recipesFor = () => reason === "crafting_table_required" ? [] : [tableRecipe];
      Object.assign(bot, { recipesAll: (_id: number, _meta: unknown, table: unknown) => table ? [tableRecipe] : [] });
      const result = station === "chest"
        ? await adapter.actions.transfer({
            source: { namespace: "player", slot: 36 }, destination: { namespace: "window", slot: 0 },
            count: 1, container: { position, expectedBlock: station },
          })
        : await adapter.actions.craft({
            result: { name: "stick" }, executions: 1,
            ...(reason === "crafting_table_required" ? {} : { table: { position, expectedBlock: station } }),
          });
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, reason);
      if (reason === "crafting_table_required") {
        assert.match(result.summary, /nearest observed crafting_table at \(0,65,1\), 1\.01m from eye/);
      } else if (reason === "out_of_reach") {
        assert.match(result.summary, /\(8,64,0\).*player feet (?:at )?\(0\.5,64,0\.5\).*8\.08m > 4\.5m/);
      } else {
        assert.match(result.summary, /air/);
        assert.match(result.summary, /\(2,64,0\)/);
        if (nearby === "close") {
          assert.ok(result.summary.includes(`nearest observed ${station} within 6m is at (0,65,1) (1.01m from eye)`), result.summary);
        } else if (nearby === "overhead") {
          assert.ok(result.summary.includes(`nearest observed ${station} within 6m is at (0,71,0) (5.88m from eye)`), result.summary);
        } else {
          assert.doesNotMatch(result.summary, /nearest observed/);
        }
      }
      assert.equal(result.sdkOutcome, "not_invoked");
      assert.equal(bot.calls.some(({ method }) => method === "openBlock" || method === "clickWindow"), false);
      assert.equal(bot.currentWindow, null);
    });
  }
});

test("out-of-reach container reports coordinates, eye distance, and 4.5-block reach limit", async () => {
  const farFurnace = { x: 8, y: 64, z: 0 };
  const { adapter } = await setup({
    items: [item("oak_log", 2, 36, 17)],
    blocks: [block("furnace", farFurnace)],
  });
  const res = await adapter.actions.furnace({
    position: farFurnace,
    steps: [{ kind: "take_output" }],
  });
  assert.equal(res.status, "rejected");
  assert.equal(res.stopReason, "out_of_reach");
  assert.match(res.summary, /furnace at \(8,64,0\)/);
  assert.match(res.summary, /blocks from eye, beyond the 4\.5-block interaction reach/);
  await adapter.shutdown();
});

test("furnace take_output rejects partial count before clicking without stranding cursor, and surfaces cursor facts on click/rejection", async () => {
  const { adapter, bot } = await setup({
    items: [item("coal", 2, 36, 111)],
    blocks: [block("furnace", FURNACE)],
  });

  // Pre-seed the furnace window opener so slot 2 holds 4 iron_ingot when opened.
  const origOpenBlock = bot.openBlock.bind(bot);
  bot.openBlock = async (target) => {
    const win = await origOpenBlock(target);
    if (bot.currentWindow !== null) {
      bot.currentWindow.slots[2] = item("iron_ingot", 4, 2, 112);
    }
    return win;
  };

  const insufficient = await adapter.actions.furnace({
    position: FURNACE,
    steps: [{ kind: "take_output", count: 5 }],
  });
  assert.equal(insufficient.stopReason, "insufficient_item");
  assert.match(insufficient.summary, /iron_ingot x4, fewer than requested 5.*omit count or pass count: 4/);
  assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);

  // 1) Partial take_output (count=1 < output=4) stops cleanly before clicking:
  // cursor remains empty and the furnace window is closed.
  const partial = await adapter.actions.furnace({
    position: FURNACE,
    steps: [{ kind: "take_output", count: 1 }],
  });
  assert.equal(partial.status, "partial", partial.summary);
  assert.equal(partial.stopReason, "partial_output_unsupported");
  assert.match(partial.summary, /iron_ingot x4/);
  assert.equal(bot.currentWindow, null);
  assert.equal(bot.inventory.selectedItem, null);

  // 2) Full-stack take_output (omitted count) succeeds immediately right after.
  const full = await adapter.actions.furnace({
    position: FURNACE,
    steps: [{ kind: "take_output" }],
  });
  assert.equal(full.status, "completed", full.summary);
  assert.equal(bot.currentWindow, null);
  assert.equal(
    full.window?.after.playerSlots.find((s) => s.item?.name === "iron_ingot")?.item?.count,
    4
  );

  // 3) If a transfer fails and leaves items on the cursor, executeFurnace must
  // NOT report completed and subsequent cursor_occupied/window.click report the cursor item.
  const origClick = bot.clickWindow.bind(bot);
  let blockDeposit = true;
  bot.clickWindow = async (slot: number, mouseButton: number, mode: number) => {
    if (blockDeposit && slot !== 2) {
      // Simulate server refusing the deposit while cursor still holds the picked stack.
      return;
    }
    return origClick(slot, mouseButton, mode);
  };
  const stranded = await adapter.actions.furnace({
    position: FURNACE,
    steps: [{ kind: "take_output" }],
  });
  assert.equal(stranded.status, "partial", stranded.summary);
  assert.equal(stranded.stopReason, "furnace_transfer_unconfirmed");
  assert.match(stranded.summary, /iron_ingot x4/);

  const blocked = await adapter.actions.furnace({
    position: FURNACE,
    steps: [{ kind: "take_output" }],
  });
  assert.equal(blocked.status, "rejected");
  assert.equal(blocked.stopReason, "cursor_occupied");
  assert.match(blocked.summary, /iron_ingot x4/);

  blockDeposit = false;
  const clickClear = await adapter.actions.windowClick({
    slot: { namespace: "player", slot: 38 },
    button: 0,
    mode: 0,
  });
  assert.equal(clickClear.status, "completed", clickClear.summary);
  assert.match(clickClear.summary, /\(cursor: empty\)/);

  await adapter.shutdown();
});

test("item.toss waits for delayed cursor clear on -999 click instead of returning toss_unconfirmed", async () => {
  const { adapter, bot } = await setup({
    items: [item("stone_pickaxe", 1, 41, 274)],
  });
  const origClick = bot.clickWindow.bind(bot);
  bot.clickWindow = async (slot: number, mouseButton: number, mode: number) => {
    if (slot === -999) {
      // Simulate 40ms server tick delay before cursor clears after drop click.
      setTimeout(() => {
        bot.inventory.selectedItem = null;
      }, 40);
      return;
    }
    return origClick(slot, mouseButton, mode);
  };

  const result = await adapter.actions.toss({
    slot: { namespace: "player", slot: 41 },
    count: 1,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.stopReason, null);
  assert.equal(bot.inventory.selectedItem, null);
  assert.equal(bot.inventory.slots[41], null);

  await adapter.shutdown();
});

test("item.merge rejects destination_full and no_matching_sources cleanly before any click", async () => {
  const { adapter, bot } = await setup({
    items: [
      item("cobblestone", 64, 25, 4),
      item("cobblestone", 12, 28, 4),
      item("dirt", 8, 29, 3),
    ],
  });

  const cases = [
    {
      name: "destination already holds a full stack (64/64)",
      request: {
        sources: [{ namespace: "player" as const, slot: 28 }],
        destination: { namespace: "player" as const, slot: 25 },
        item: { name: "cobblestone" },
      },
      expectedStopReason: "destination_full",
      expectedSummary: /already full \(cobblestone x64\)/,
    },
    {
      name: "no requested source slot holds the requested item",
      request: {
        sources: [{ namespace: "player" as const, slot: 29 }],
        destination: { namespace: "player" as const, slot: 28 },
        item: { name: "cobblestone" },
      },
      expectedStopReason: "no_matching_sources",
      expectedSummary: /none of the requested source slots hold cobblestone/,
    },
  ] as const;

  let clicks = 0;
  const origClick = bot.clickWindow.bind(bot);
  bot.clickWindow = async (slot, mouseButton, mode) => {
    clicks += 1;
    return origClick(slot, mouseButton, mode);
  };

  for (const entry of cases) {
    const result = await adapter.actions.merge(entry.request);
    assert.equal(result.status, "rejected", entry.name);
    assert.equal(result.stopReason, entry.expectedStopReason, entry.name);
    assert.match(result.summary, entry.expectedSummary, entry.name);
  }
  assert.equal(clicks, 0, "no window clicks should be issued on preflight rejection");

  await adapter.shutdown();
});

test("item.merge matches destination and sources by identity even when item.count is passed", async () => {
  const { adapter, bot } = await setup({
    items: [
      item("gold_ingot", 1, 16, 266),
      item("gold_ingot", 1, 22, 266),
      item("gold_ingot", 1, 26, 266),
      item("copper_ingot", 1, 18, 267),
    ],
  });

  const merged = await adapter.actions.merge({
    sources: [
      { namespace: "player", slot: 22 },
      { namespace: "player", slot: 26 },
    ],
    destination: { namespace: "player", slot: 16 },
    item: { name: "gold_ingot", count: 3 },
  });
  assert.equal(merged.status, "completed");
  assert.equal(bot.inventory.slots[16]?.count, 3);
  assert.equal(bot.inventory.slots[22], null);
  assert.equal(bot.inventory.slots[26], null);

  const mismatch = await adapter.actions.merge({
    sources: [{ namespace: "player", slot: 16 }],
    destination: { namespace: "player", slot: 18 },
    item: { name: "gold_ingot", count: 3 },
  });
  assert.equal(mismatch.status, "rejected");
  assert.equal(mismatch.stopReason, "destination_mismatch");

  await adapter.shutdown();
});

test("item.toss reports terminal slot_refilled/failed on synced refill instead of leaking unknown, and keeps genuine sync/cursor failures unknown", async (t) => {
  await t.test("synced ground-drop refill returns failed + slot_refilled with factual slot summary and no fake consumption", async () => {
    const { adapter, bot } = await setup({
      items: [item("diorite", 18, 30, 1)],
    });
    const origClick = bot.clickWindow.bind(bot);
    bot.clickWindow = async (slot, mouseButton, mode) => {
      await origClick(slot, mouseButton, mode);
      if (slot === -999) {
        // Simulate a nearby ground drop immediately refilling player:30 after toss.
        bot.inventory.slots[30] = item("diorite", 18, 30, 1);
      }
    };
    const result = await adapter.actions.toss({
      slot: { namespace: "player", slot: 30 },
      count: 18,
      item: { name: "diorite" },
    });
    assert.equal(result.status, "failed", result.summary);
    assert.equal(result.stopReason, "slot_refilled");
    assert.equal(result.effectsKnown, true);
    assert.equal(result.observedOutcome, "not_observed");
    assert.deepEqual(result.effectAccounting?.consumed ?? [], []);
    assert.match(result.summary, /did not free the slot: player:30 now holds diorite x18/);
    assert.match(result.summary, /step away from item drops before tossing/);
    await adapter.shutdown();
  });

  await t.test("genuine sync failure keeps status unknown with honest unconfirmed summary and empty consumption", async () => {
    const { adapter, bot } = await setup({
      items: [item("granite", 8, 15, 1)],
    });
    const origClick = bot.clickWindow.bind(bot);
    bot.clickWindow = async (slot, mouseButton, mode) => {
      await origClick(slot, mouseButton, mode);
      if (slot === -999) {
        bot.inventory.slots[15] = item("granite", 8, 15, 1);
      }
    };
    bot.syncWindow = async () => {
      throw new Error("sync timeout");
    };
    const result = await adapter.actions.toss({
      slot: { namespace: "player", slot: 15 },
      count: 8,
      item: { name: "granite" },
    });
    assert.equal(result.status, "unknown", result.summary);
    assert.equal(result.stopReason, "toss_unconfirmed");
    assert.equal(result.effectsKnown, false);
    assert.deepEqual(result.effectAccounting?.consumed ?? [], []);
    assert.match(result.summary, /is unconfirmed \(window sync did not complete\)/);
    await adapter.shutdown();
  });
});

test("item.toss closes a stale open merchant window for player-slot tosses and rejects cursor_occupied without closing", async (t) => {
  await t.test("stale open merchant window with empty cursor is closed before tossing from player inventory", async () => {
    const { adapter, bot } = await setup({
      items: [item("gravel", 15, 30, 13)],
      entities: [
        {
          id: 19,
          name: "wandering_trader",
          type: "mob",
          isValid: true,
          position: { x: 1, y: 64, z: 0 },
          height: 1.95,
        },
      ],
    });
    await bot.openEntity(bot.entities[19]!);
    assert.equal(bot.currentWindow?.type, "minecraft:merchant");
    const origClick = bot.clickWindow.bind(bot);
    bot.clickWindow = async (slot, mouseButton, mode) => {
      if (bot.currentWindow?.type === "minecraft:merchant") {
        throw new TypeError("Cannot read properties of undefined (reading 'tradeDisabled')");
      }
      return origClick(slot, mouseButton, mode);
    };

    const result = await adapter.actions.toss({
      slot: { namespace: "player", slot: 30 },
      count: 15,
      item: { name: "gravel" },
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.currentWindow, null);
    assert.equal(bot.inventory.slots[30], null);
    await adapter.shutdown();
  });

  await t.test("open merchant window with occupied cursor rejects cursor_occupied and preserves window", async () => {
    const { adapter, bot } = await setup({
      items: [item("gravel", 15, 30, 13)],
      entities: [
        {
          id: 19,
          name: "wandering_trader",
          type: "mob",
          isValid: true,
          position: { x: 1, y: 64, z: 0 },
          height: 1.95,
        },
      ],
    });
    const win = await bot.openEntity(bot.entities[19]!);
    win.selectedItem = item("emerald", 4, -1, 388);

    const result = await adapter.actions.toss({
      slot: { namespace: "player", slot: 30 },
      count: 15,
      item: { name: "gravel" },
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "cursor_occupied");
    assert.match(result.summary, /emerald x4/);
    assert.equal(bot.currentWindow, win, "must not close window while cursor holds items");
    assert.equal(win.selectedItem?.name, "emerald");
    await adapter.shutdown();
  });
});

test("item.transfer and item.merge reject window-namespace calls without an open container and invalid player crafting/result destinations before clicking", async (t) => {
  await t.test("item.transfer with window:0 and no open container rejects no_container_open with zero clicks", async () => {
    const { adapter, bot } = await setup({
      items: [item("cobblestone", 64, 41, 4)],
    });
    const result = await adapter.actions.transfer({
      source: { namespace: "player", slot: 41 },
      destination: { namespace: "window", slot: 0 },
      count: 64,
      item: { name: "cobblestone" },
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "no_container_open");
    assert.match(result.summary, /container: \{ position, expectedBlock \}/);
    assert.equal(bot.inventory.selectedItem, null);
    assert.equal(bot.calls.filter((c) => c.method === "clickWindow").length, 0);
    await adapter.shutdown();
  });

  await t.test("item.transfer into player inventory crafting result (player:0) or grid/armor (player:1..8) rejects before clicking", async () => {
    const { adapter, bot } = await setup({
      items: [item("cobblestone", 64, 41, 4)],
    });
    const toResult = await adapter.actions.transfer({
      source: { namespace: "player", slot: 41 },
      destination: { namespace: "player", slot: 0 },
      count: 64,
    });
    assert.equal(toResult.status, "rejected", toResult.summary);
    assert.equal(toResult.stopReason, "output_only_slot");
    assert.equal(bot.inventory.selectedItem, null);

    const toGrid = await adapter.actions.transfer({
      source: { namespace: "player", slot: 41 },
      destination: { namespace: "player", slot: 1 },
      count: 64,
    });
    assert.equal(toGrid.status, "rejected", toGrid.summary);
    assert.equal(toGrid.stopReason, "invalid_destination_slot");
    assert.equal(bot.inventory.selectedItem, null);
    assert.equal(bot.calls.filter((c) => c.method === "clickWindow").length, 0);
    await adapter.shutdown();
  });

  await t.test("item.merge with window-namespace destination and no open container rejects no_container_open before clicking", async () => {
    const { adapter, bot } = await setup({
      items: [item("dirt", 16, 20, 3)],
    });
    const result = await adapter.actions.merge({
      sources: [{ namespace: "player", slot: 20 }],
      destination: { namespace: "window", slot: 0 },
      item: { name: "dirt" },
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "no_container_open");
    assert.equal(bot.calls.filter((c) => c.method === "clickWindow").length, 0);
    await adapter.shutdown();
  });
});

test("window.click rejects unsupported mode 3 before clicking and surfaces empty-cursor guidance on mode 4 with occupied cursor", async (t) => {
  await t.test("mode 3 rejects unsupported_click_mode without invoking clickWindow", async () => {
    const { adapter, bot } = await setup({
      items: [item("gravel", 15, 19, 13)],
    });
    const result = await adapter.actions.windowClick({
      slot: { namespace: "player", slot: 19 },
      button: 0,
      mode: 3,
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "unsupported_click_mode");
    assert.match(result.summary, /mode 3/);
    assert.equal(bot.calls.filter((c) => c.method === "clickWindow").length, 0);
    await adapter.shutdown();
  });

  await t.test("mode 4 with occupied cursor notes that mode 4 requires an empty cursor", async () => {
    const { adapter, bot } = await setup({
      items: [item("dirt", 4, 12, 3)],
    });
    (bot.inventory as { selectedItem: FakeItem | null }).selectedItem = item("dirt", 4, -1, 3);
    const result = await adapter.actions.windowClick({
      slot: { namespace: "player", slot: 12 },
      button: 0,
      mode: 4,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.match(result.summary, /mode 4 drop does not act while cursor is occupied/);
    await adapter.shutdown();
  });
});


test("item.transfer rejects unaddressable or mismatched player source slots before opening container", async (t) => {
  await t.test("armor slot 5 with container rejects source_slot_unavailable before opening chest", async () => {
    const { adapter, bot } = await setup({
      items: [item("iron_helmet", 1, 5, 306)],
      blocks: [block("chest", CHEST)],
    });
    const result = await adapter.actions.transfer({
      container: { position: CHEST, expectedBlock: "chest" },
      source: { namespace: "player", slot: 5 },
      destination: { namespace: "window", slot: 1 },
      item: { name: "iron_helmet", count: 1 },
      count: 1,
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "source_slot_unavailable");
    assert.match(result.summary, /9\.\.44/);
    assert.equal(bot.calls.filter((c) => c.method === "openContainer").length, 0);
    await adapter.shutdown();
  });

  await t.test("stale player source slot mismatch rejects before opening chest with zero writes", async () => {
    const { adapter, bot } = await setup({
      items: [item("cobblestone", 12, 42, 4)],
      blocks: [block("chest", CHEST)],
    });
    const result = await adapter.actions.transfer({
      container: { position: CHEST, expectedBlock: "chest" },
      source: { namespace: "player", slot: 42 },
      destination: { namespace: "window", slot: 2 },
      item: { name: "raw_copper", count: 12 },
      count: 12,
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "source_item_mismatch");
    assert.equal(bot.calls.filter((c) => c.method === "openContainer").length, 0);
    await adapter.shutdown();
  });
});

test("item.toss recovers post-sync cursor residue without wedging cursor_occupied", async (t) => {
  await t.test("server-rejected full toss with cursor residue returns item to source slot and reports failed instead of wedging cursor", async () => {
    const { adapter, bot } = await setup({
      items: [item("glass", 2, 31, 20)],
    });
    let syncCount = 0;
    bot.syncWindow = async () => {
      syncCount += 1;
      if (syncCount === 1) {
        // Simulate server resync revealing -999 drop was rejected and glass x2 stayed on cursor.
        bot.inventory.slots[31] = null;
        (bot.inventory as { selectedItem: FakeItem | null }).selectedItem = item("glass", 2, -1, 20);
      }
    };
    const result = await adapter.actions.toss({
      slot: { namespace: "player", slot: 31 },
      count: 2,
      item: { name: "glass" },
    });
    assert.equal(result.status, "failed", result.summary);
    assert.equal(result.stopReason, "toss_unconfirmed");
    assert.equal(result.effectsKnown, true);
    assert.equal(bot.inventory.selectedItem, null, "cursor must be empty after post-sync recovery");
    assert.equal(bot.inventory.slots[31]?.name, "glass");
    assert.equal(bot.inventory.slots[31]?.count, 2);
    assert.match(result.summary, /cursor residue was returned to inventory/);
    await adapter.shutdown();
  });

  await t.test("partial toss with post-sync cursor residue returns remainder to source slot and completes cleanly", async () => {
    const { adapter, bot } = await setup({
      items: [item("raw_copper", 24, 26, 700)],
    });
    let syncCount = 0;
    bot.syncWindow = async () => {
      syncCount += 1;
      if (syncCount === 1) {
        // Simulate server resync showing 8 dropped and remaining 16 still held on cursor.
        bot.inventory.slots[26] = null;
        (bot.inventory as { selectedItem: FakeItem | null }).selectedItem = item("raw_copper", 16, -1, 700);
      }
    };
    const result = await adapter.actions.toss({
      slot: { namespace: "player", slot: 26 },
      count: 8,
      item: { name: "raw_copper" },
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.stopReason, null);
    assert.equal(bot.inventory.selectedItem, null);
    assert.equal(bot.inventory.slots[26]?.count, 16);
    assert.match(result.summary, /stepping toward the drop may re-collect it/);
    await adapter.shutdown();
  });

  await t.test("partial toss when source slot is refilled by another item parks cursor residue in an empty player slot without swapping", async () => {
    const { adapter, bot } = await setup({
      items: [item("raw_copper", 24, 26, 700)],
    });
    let syncCount = 0;
    bot.syncWindow = async () => {
      syncCount += 1;
      if (syncCount === 1) {
        // Source slot 26 was refilled by dirt while remaining 16 raw_copper stayed on cursor.
        bot.inventory.slots[26] = item("dirt", 1, 26, 3);
        (bot.inventory as { selectedItem: FakeItem | null }).selectedItem = item("raw_copper", 16, -1, 700);
      }
    };
    const result = await adapter.actions.toss({
      slot: { namespace: "player", slot: 26 },
      count: 8,
      item: { name: "raw_copper" },
    });
    assert.equal(result.status, "failed", result.summary);
    assert.equal(bot.inventory.selectedItem, null, "cursor must be empty after parking residue in empty player slot");
    assert.equal(bot.inventory.slots[26]?.name, "dirt", "original refilled slot must not be swapped onto cursor");
    const parked = bot.inventory.slots.find((s) => s !== null && s !== undefined && s.name === "raw_copper");
    assert.equal(parked?.count, 16, "cursor residue must be preserved in an empty player slot");
    await adapter.shutdown();
  });
});

test("item.transfer includes bounded observed container slot summaries only when confirmed on a container window", async (t) => {
  await t.test("player source mismatch does not suggest container slots", async () => {
    const { adapter, bot } = await setup({ items: [item("stone", 4, 36, 1)], containers: { [`${CHEST.x},${CHEST.y},${CHEST.z}`]: [item("obsidian", 3, 0, 49), ...Array<null>(26).fill(null)] } });
    await bot.openBlock(block("chest", CHEST));
    const result = await adapter.actions.transfer({ source: { namespace: "player", slot: 36 }, destination: { namespace: "window", slot: 1 }, item: { name: "obsidian" }, count: 1 });
    assert.equal(result.stopReason, "source_item_mismatch");
    assert.doesNotMatch(result.summary, /not in container|matching ".*" at w/);
    assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);
    await adapter.shutdown();
  });

  await t.test("post-open rejections include non-empty container slots or empty marker while closing container", async () => {
    const cases: readonly {
      readonly label: string;
      readonly containerSlots: (FakeItem | null)[];
      readonly request: Parameters<MinecraftAdapter["actions"]["transfer"]>[0];
      readonly expectedStopReason: string;
      readonly expectedPattern: RegExp;
    }[] = [
      {
        label: "source_slot_empty reports occupied container slots",
        containerSlots: [
          item("cobblestone", 57, 0, 4),
          item("cobblestone", 54, 1, 4),
          ...Array<null>(25).fill(null),
        ],
        request: {
          container: { position: CHEST, expectedBlock: "chest" },
          source: { namespace: "window", slot: 3 },
          destination: { namespace: "player", slot: 36 },
          count: 1,
        },
        expectedStopReason: "source_slot_empty",
        expectedPattern:
          /\(container slots: empty: w2, w3, w4, w5, w6, w7, w8, w9 \(\+17 more\); w0:cobblestone x57, w1:cobblestone x54\)$/,
      },
      {
        label: "source_item_mismatch reports actual container slots",
        containerSlots: [
          item("cobblestone", 20, 0, 4),
          ...Array<null>(26).fill(null),
        ],
        request: {
          container: { position: CHEST, expectedBlock: "chest" },
          source: { namespace: "window", slot: 0 },
          destination: { namespace: "player", slot: 36 },
          item: { name: "bread" },
          count: 1,
        },
        expectedStopReason: "source_item_mismatch",
        expectedPattern:
          /\("bread" not in container; container slots: empty: w1, w2, w3, w4, w5, w6, w7, w8 \(\+18 more\); w0:cobblestone x20\)$/,
      },
      {
        label: "matching high slot",
        containerSlots: Array.from({ length: 27 }, (_, slot) => slot === 24 ? item("obsidian", 3, slot, 49) : item("cobblestone", 1, slot, 4)),
        request: { container: { position: CHEST, expectedBlock: "chest" }, source: { namespace: "window", slot: 0 }, destination: { namespace: "player", slot: 36 }, item: { name: "obsidian" }, count: 1 },
        expectedStopReason: "source_item_mismatch",
        expectedPattern: /matching "obsidian" at w24; .*w24:obsidian x3/,
      },
      {
        label: "prefixed item name matches high slot",
        containerSlots: Array.from({ length: 27 }, (_, slot) => slot === 24 ? item("obsidian", 3, slot, 49) : item("cobblestone", 1, slot, 4)),
        request: { container: { position: CHEST, expectedBlock: "chest" }, source: { namespace: "window", slot: 0 }, destination: { namespace: "player", slot: 36 }, item: { name: "minecraft:obsidian" }, count: 1 },
        expectedStopReason: "source_item_mismatch",
        expectedPattern: /matching "minecraft:obsidian" at w24/,
      },
      {
        label: "completely empty chest reports empty with free range",
        containerSlots: Array<null>(27).fill(null),
        request: {
          container: { position: CHEST, expectedBlock: "chest" },
          source: { namespace: "window", slot: 0 },
          destination: { namespace: "player", slot: 36 },
          count: 1,
        },
        expectedStopReason: "source_slot_empty",
        expectedPattern: /\(container slots: empty \(free: w0\.\.w26\)\)$/,
      },
      {
        label: "18 non-empty slots and bounded empty list",
        containerSlots: Array.from({ length: 27 }, (_, slot) =>
          slot < 18 ? item("cobblestone", slot + 1, slot, 4) : null
        ),
        request: {
          container: { position: CHEST, expectedBlock: "chest" },
          source: { namespace: "window", slot: 20 },
          destination: { namespace: "player", slot: 36 },
          count: 1,
        },
        expectedStopReason: "source_slot_empty",
        expectedPattern:
          /\(container slots: empty: w18, w19, w20, w21, w22, w23, w24, w25 \(\+1 more\); w0:cobblestone x1, .*w17:cobblestone x18\)$/,
      },
    ];

    for (const entry of cases) {
      const { adapter, bot } = await setup({
        blocks: [block("chest", CHEST)],
        containers: { [`${CHEST.x},${CHEST.y},${CHEST.z}`]: entry.containerSlots },
      });
      const result = await adapter.actions.transfer(entry.request);
      assert.equal(result.status, "failed", `${entry.label}: ${result.summary}`);
      assert.equal(result.effectsKnown, true, entry.label);
      assert.equal(result.stopReason, entry.expectedStopReason, entry.label);
      assert.match(result.summary, entry.expectedPattern, entry.label);
      assert.equal(bot.currentWindow, null, `${entry.label}: container should close on rejection`);
      assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);
      await adapter.shutdown();
    }

    // item.merge post-open zero-click rejection must also return terminal failed (not unknown)
    const { adapter: mergeAdapter, bot: mergeBot } = await setup({
      blocks: [block("chest", CHEST)],
      containers: { [`${CHEST.x},${CHEST.y},${CHEST.z}`]: Array<null>(27).fill(null) },
    });
    const mergeResult = await mergeAdapter.actions.merge({
      container: { position: CHEST, expectedBlock: "chest" },
      destination: { namespace: "window", slot: 0 },
      sources: [{ namespace: "window", slot: 1 }],
      item: { name: "cobblestone" },
    });
    assert.equal(mergeResult.status, "failed", mergeResult.summary);
    assert.equal(mergeResult.effectsKnown, true);
    assert.equal(mergeResult.stopReason, "no_matching_sources");
    assert.equal(mergeBot.currentWindow, null);
    await mergeAdapter.shutdown();
  });

  await t.test("completed container transfer appends post-transfer remaining container slots", async () => {
    const { adapter } = await setup({
      blocks: [block("chest", CHEST)],
      containers: {
        [`${CHEST.x},${CHEST.y},${CHEST.z}`]: [
          item("cobblestone", 10, 0, 4),
          null,
          item("bread", 3, 2, 297),
          ...Array<null>(24).fill(null),
        ],
      },
    });
    const taken = await adapter.actions.transfer({
      container: { position: CHEST, expectedBlock: "chest" },
      source: { namespace: "window", slot: 0 },
      destination: { namespace: "player", slot: 36 },
      count: 10,
      closeContainer: false,
    });
    assert.equal(taken.status, "completed", taken.summary);
    assert.match(
      taken.summary,
      /; container slots: empty: w0, w1, w3, w4, w5, w6, w7, w8 \(\+18 more\); w2:bread x3$/
    );

    const emptied = await adapter.actions.transfer({
      source: { namespace: "window", slot: 2 },
      destination: { namespace: "player", slot: 37 },
      count: 3,
      closeContainer: true,
    });
    assert.equal(emptied.status, "completed", emptied.summary);
    assert.match(emptied.summary, /; container slots: empty \(free: w0\.\.w26\)$/);
    await adapter.shutdown();
  });

  await t.test("item.transfer reports exact empty container slot indices across destination_capacity, destination_mismatch, completed, full, and already-open rejections with zero unauthorized clicks", async () => {
    const sparseSlots = (): (FakeItem | null)[] => {
      const occupied = new Set([0, 1, 2, 3, 4, 5, 6, 7, 10, 12]);
      return Array.from({ length: 27 }, (_, slot) =>
        occupied.has(slot)
          ? slot === 0
            ? item("cobblestone", 64, slot, 4)
            : slot === 10
              ? item("oak_planks", 16, slot, 5)
              : item("dirt", 32, slot, 3)
          : null
      );
    };
    const fiveFreeSlots = (): (FakeItem | null)[] =>
      Array.from({ length: 27 }, (_, slot) =>
        slot < 22 ? item("cobblestone", 64, slot, 4) : null
      );
    const fullSlots = (): (FakeItem | null)[] =>
      Array.from({ length: 27 }, (_, slot) =>
        slot === 0
          ? item("cobblestone", 64, slot, 4)
          : item("dirt", 64, slot, 3)
      );

    const failureCases: readonly {
      readonly label: string;
      readonly containerSlots: (FakeItem | null)[];
      readonly destinationSlot: number;
      readonly expectedStopReason: string;
      readonly expectedEmptyFragment: string;
      readonly expectedOccupiedFragment: string;
      readonly expectedMismatchReason?: string;
      readonly emptyClauseLimit?: number;
    }[] = [
      {
        label: "18 occupied slots leave the full empty-slot clause visible on destination_capacity",
        containerSlots: Array.from({ length: 27 }, (_, slot) => {
          if (slot >= 18) return null;
          if (slot === 0) return item("cobblestone", 64, slot, 4);
          return slot % 2 === 0
            ? item("granite", 63, slot, 2)
            : item("diorite", 63, slot, 3);
        }),
        destinationSlot: 0,
        expectedStopReason: "destination_capacity",
        expectedOccupiedFragment: "w17:diorite x63",
        expectedEmptyFragment: "empty: w18, w19, w20, w21, w22, w23, w24, w25 (+1 more)",
        emptyClauseLimit: 240,
      },
      {
        label: "partially filled chest (>8 empty) on destination_capacity",
        containerSlots: sparseSlots(),
        destinationSlot: 0,
        expectedStopReason: "destination_capacity",
        expectedOccupiedFragment: "w0:cobblestone x64",
        expectedEmptyFragment: "empty: w8, w9, w11, w13, w14, w15, w16, w17 (+9 more)",
      },
      {
        label: "partially filled chest (>8 empty) on destination_mismatch",
        containerSlots: sparseSlots(),
        destinationSlot: 10,
        expectedStopReason: "destination_mismatch",
        expectedMismatchReason: "the destination holds a different item identity",
        expectedOccupiedFragment: "w10:oak_planks x16",
        expectedEmptyFragment: "empty: w8, w9, w11, w13, w14, w15, w16, w17 (+9 more)",
      },
      {
        label: "partially filled chest (<=8 empty) omits (+N more)",
        containerSlots: fiveFreeSlots(),
        destinationSlot: 0,
        expectedStopReason: "destination_capacity",
        expectedOccupiedFragment: "w21:cobblestone x64",
        expectedEmptyFragment: "empty: w22, w23, w24, w25, w26",
      },
      {
        label: "full chest reports empty: none on destination_capacity",
        containerSlots: fullSlots(),
        destinationSlot: 0,
        expectedStopReason: "destination_capacity",
        expectedOccupiedFragment: "w25:dirt x64",
        expectedEmptyFragment: "empty: none",
        emptyClauseLimit: 200,
      },
      {
        label: "full chest reports no empty slots on destination_mismatch even with a matching partial stack",
        containerSlots: [...fullSlots().slice(0, 26), item("cobblestone", 4, 26, 4)],
        destinationSlot: 1,
        expectedStopReason: "destination_mismatch",
        expectedMismatchReason: "the destination holds a different item identity and the container has no empty slots (full)",
        expectedOccupiedFragment: "w25:dirt x64",
        expectedEmptyFragment: "empty: none",
        emptyClauseLimit: 200,
      },
    ];

    for (const tc of failureCases) {
      const { adapter, bot } = await setup({
        items: [item("cobblestone", 12, 36, 4)],
        blocks: [block("chest", CHEST)],
        containers: { [`${CHEST.x},${CHEST.y},${CHEST.z}`]: tc.containerSlots },
      });
      const result = await adapter.actions.transfer({
        container: { position: CHEST, expectedBlock: "chest" },
        source: { namespace: "player", slot: 36 },
        destination: { namespace: "window", slot: tc.destinationSlot },
        item: { name: "cobblestone" },
        count: 4,
      });
      assert.equal(result.status, "failed", `${tc.label}: ${result.summary}`);
      assert.equal(result.effectsKnown, true, tc.label);
      assert.equal(result.stopReason, tc.expectedStopReason, tc.label);
      if (tc.expectedMismatchReason !== undefined) {
        assert.ok(
          result.summary.startsWith(`${tc.expectedMismatchReason} (container slots:`),
          `${tc.label}: ${result.summary}`
        );
      }
      assert.ok(
        result.summary.includes(tc.expectedOccupiedFragment),
        `${tc.label}: expected "${tc.expectedOccupiedFragment}" in "${result.summary}"`
      );
      assert.ok(
        result.summary.slice(0, tc.emptyClauseLimit).includes(
          `container slots: ${tc.expectedEmptyFragment}; w0:`
        ),
        `${tc.label}: expected "${tc.expectedEmptyFragment}" before w0 in "${result.summary}"`
      );
      assert.equal(
        bot.calls.filter((call) => call.method === "clickWindow").length,
        0,
        `${tc.label}: must perform zero slot clicks and never rewrite caller destination`
      );
      assert.equal(
        bot.inventory.slots[36]?.count,
        12,
        `${tc.label}: player source stack must remain untouched`
      );
      assert.equal(bot.currentWindow, null, tc.label);
      await adapter.shutdown();
    }

    // Completed transfer into w8 of sparse chest reports remaining empty slots,
    // and a follow-up rejection on the still-open window also reports empty slots with zero clicks.
    const { adapter, bot } = await setup({
      items: [item("cobblestone", 16, 36, 4)],
      blocks: [block("chest", CHEST)],
      containers: { [`${CHEST.x},${CHEST.y},${CHEST.z}`]: sparseSlots() },
    });
    const stored = await adapter.actions.transfer({
      container: { position: CHEST, expectedBlock: "chest" },
      source: { namespace: "player", slot: 36 },
      destination: { namespace: "window", slot: 8 },
      item: { name: "cobblestone" },
      count: 4,
      closeContainer: false,
    });
    assert.equal(stored.status, "completed", stored.summary);
    assert.ok(
      stored.summary.includes("w8:cobblestone x4"),
      stored.summary
    );
    assert.ok(
      stored.summary.includes("container slots: empty: w9, w11, w13, w14, w15, w16, w17, w18 (+8 more); w0:"),
      stored.summary
    );

    const clicksBeforeReject = bot.calls.filter((call) => call.method === "clickWindow").length;
    const rejectedOpen = await adapter.actions.transfer({
      source: { namespace: "player", slot: 36 },
      destination: { namespace: "window", slot: 0 },
      item: { name: "cobblestone" },
      count: 4,
    });
    assert.equal(rejectedOpen.status, "rejected", rejectedOpen.summary);
    assert.equal(rejectedOpen.stopReason, "destination_capacity");
    assert.ok(
      rejectedOpen.summary.includes("container slots: empty: w9, w11, w13, w14, w15, w16, w17, w18 (+8 more); w0:"),
      rejectedOpen.summary
    );
    assert.equal(
      bot.calls.filter((call) => call.method === "clickWindow").length,
      clicksBeforeReject,
      "rejected open-window transfer must perform zero clicks"
    );
    await adapter.shutdown();

    const makeEmptySnapshot = (
      slotIndices: readonly number[],
      inventoryStart: number
    ): MinecraftWindowSnapshot => ({
      ownerId: "owner-test",
      sessionId: "session-test",
      windowId: 1,
      windowType: "minecraft:generic_9x3",
      title: null,
      state: "open",
      sourceEpoch: 1,
      dimension: "overworld",
      environmentRevision: "1",
      observedAt: 1,
      revision: 1,
      inventoryStart,
      inventoryEnd: inventoryStart + 36,
      hotbarStart: inventoryStart + 27,
      craftingResultSlot: -1,
      slots: slotIndices.map((slot) => ({
        namespace: "window" as const,
        slot,
        item: null,
      })),
      playerSlots: [],
      cursorKnown: true,
      cursor: null,
    });

    for (const { label, size } of [{ label: "single chest", size: 27 }, { label: "double chest", size: 54 }, { label: "larger container", size: 56 }]) {
      const snapshot = makeEmptySnapshot(Array.from({ length: size }, (_, i) => i), size);
      const occupied: MinecraftWindowSnapshot = { ...snapshot, slots: snapshot.slots.map((slot) => ({ ...slot, item: { name: slot.slot === 24 ? "obsidian" : "stone", count: slot.slot === 24 ? 3 : 1, type: null, metadata: null, nbtHash: null, durabilityUsed: null, maxDurability: null, customName: null, enchants: null, slot: slot.slot } })) };
      const summary = summarizeContainerSlots(occupied)!;
      assert.match(summary, /w24:obsidian x3/, label);
      if (size >= 54) assert.match(summary, /w53:stone x1/);
      if (size === 56) assert.match(summary, /\+2 more/);
      else assert.doesNotMatch(summary, /\+\d+ more/);
    }

    const emptyCases: ReadonlyArray<{
      readonly label: string;
      readonly slotIndices: readonly number[];
      readonly inventoryStart: number;
      readonly expected: string | null;
    }> = [
      {
        label: "zero container slots returns null",
        slotIndices: [],
        inventoryStart: 1,
        expected: null,
      },
      {
        label: "single empty slot at index 0 formats w0 (not w0..w0)",
        slotIndices: [0],
        inventoryStart: 1,
        expected: "container slots: empty (free: w0)",
      },
      {
        label: "single empty slot at non-zero index formats actual slot id",
        slotIndices: [3],
        inventoryStart: 5,
        expected: "container slots: empty (free: w3)",
      },
      {
        label: "contiguous non-zero-based empty slots preserve actual bounds",
        slotIndices: [2, 3, 4],
        inventoryStart: 6,
        expected: "container slots: empty (free: w2..w4)",
      },
      {
        label: "non-contiguous empty slots list exact observed slot ids",
        slotIndices: [1, 3, 7],
        inventoryStart: 10,
        expected: "container slots: empty (free: w1, w3, w7)",
      },
      {
        label: "non-contiguous empty slots (>8) bound output with (+N more)",
        slotIndices: [1, 3, 5, 7, 9, 11, 13, 15, 17, 19],
        inventoryStart: 25,
        expected: "container slots: empty (free: w1, w3, w5, w7, w9, w11, w13, w15 (+2 more))",
      },
    ];
    for (const tc of emptyCases) {
      assert.equal(
        summarizeContainerSlots(makeEmptySnapshot(tc.slotIndices, tc.inventoryStart)),
        tc.expected,
        tc.label
      );
    }
  });

  await t.test("a full open chest reports capacity only for destinations in its storage slots", async () => {
    const { adapter, bot } = await setup({
      items: [item("stone", 4, 36, 1), item("dirt", 1, 9, 3)],
      containers: {
        [`${CHEST.x},${CHEST.y},${CHEST.z}`]: Array.from({ length: 27 }, (_, slot) => item("dirt", 1, slot, 3)),
      },
    });
    const chest = await bot.openBlock(block("chest", CHEST));
    const cases = [
      { label: "chest slot", destination: { namespace: "window", slot: 0 }, full: true },
      { label: "player slot", destination: { namespace: "player", slot: 9 }, full: false },
      { label: "player slot by window index", destination: { namespace: "window", slot: 27 }, full: false },
    ] as const;
    for (const { label, destination, full } of cases) {
      const result = await adapter.actions.transfer({
        source: { namespace: "player", slot: 36 }, destination, count: 1,
      });
      assert.equal(result.status, "rejected", label);
      assert.equal(result.stopReason, "destination_mismatch", label);
      assert.equal(
        result.summary.includes("the container has no empty slots (full)"), full, `${label}: ${result.summary}`
      );
    }
    assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);
    assert.equal(bot.currentWindow, chest);
    await adapter.shutdown();
  });

  await t.test("player-only transfer and unsynced container transfer omit container slot summaries", async () => {
    const playerOnly = await setup({
      items: [item("stone", 4, 36, 103)],
    });
    const moved = await playerOnly.adapter.actions.transfer({
      source: { namespace: "player", slot: 36 },
      destination: { namespace: "player", slot: 37 },
      count: 2,
    });
    assert.equal(moved.status, "completed", moved.summary);
    assert.doesNotMatch(moved.summary, /container slots:/);
    await playerOnly.adapter.shutdown();

    const unsynced = await setup({
      blocks: [block("chest", CHEST)],
      containers: {
        [`${CHEST.x},${CHEST.y},${CHEST.z}`]: [
          item("cobblestone", 8, 0, 4),
          ...Array<null>(26).fill(null),
        ],
      },
    });
    unsynced.bot.syncWindow = async () => {
      throw new Error("sync timeout");
    };
    const unknown = await unsynced.adapter.actions.transfer({
      container: { position: CHEST, expectedBlock: "chest" },
      source: { namespace: "window", slot: 0 },
      destination: { namespace: "player", slot: 36 },
      count: 4,
      closeContainer: true,
    });
    assert.equal(unknown.status, "unknown", unknown.summary);
    assert.doesNotMatch(
      unknown.summary,
      /container slots:/,
      "unsynced transfer must not claim confirmed container slots"
    );
    await unsynced.adapter.shutdown();
  });

  await t.test("transfer and merge reject non-container station targets pre-dispatch and return terminal failed on post-open unexpected_window", async () => {
    // 1. Pre-dispatch rejection for furnace / crafting_table with zero openBlock calls.
    const stationCases = [
      { label: "furnace transfer", blockName: "furnace", expectedHint: /furnace\.operate/ },
      { label: "crafting_table transfer", blockName: "crafting_table", expectedHint: /craft\.recipe/ },
    ] as const;
    for (const tc of stationCases) {
      const { adapter, bot } = await setup({
        items: [item("coal", 8, 36, 263)],
        blocks: [block(tc.blockName, CHEST)],
      });
      const res = await adapter.actions.transfer({
        source: { namespace: "player", slot: 36 },
        destination: { namespace: "window", slot: 1 },
        count: 4,
        item: { name: "coal" },
        container: { position: CHEST, expectedBlock: tc.blockName },
      });
      assert.equal(res.status, "rejected", `${tc.label}: ${res.summary}`);
      assert.equal(res.stopReason, "unexpected_window");
      assert.match(res.summary, tc.expectedHint);
      assert.equal(bot.calls.filter((c) => c.method === "openBlock").length, 0);
      await adapter.shutdown();
    }

    // 2. Merge pre-dispatch rejection for blast_furnace.
    const mergeStation = await setup({
      items: [item("coal", 8, 36, 263)],
      blocks: [block("blast_furnace", CHEST)],
    });
    const mergeRes = await mergeStation.adapter.actions.merge({
      sources: [{ namespace: "player", slot: 36 }],
      destination: { namespace: "window", slot: 1 },
      item: { name: "coal" },
      container: { position: CHEST, expectedBlock: "blast_furnace" },
    });
    assert.equal(mergeRes.status, "rejected", mergeRes.summary);
    assert.equal(mergeRes.stopReason, "unexpected_window");
    assert.match(mergeRes.summary, /furnace\.operate/);
    assert.equal(mergeStation.bot.calls.filter((c) => c.method === "openBlock").length, 0);
    await mergeStation.adapter.shutdown();

    // 3. Post-open unexpected_window (e.g. server opens a non-storage window for a chest block)
    // returns terminal failed with effectsKnown: true and closes the window cleanly instead of leaking unknown.
    const mismatch = await setup({
      items: [item("coal", 8, 36, 263)],
      blocks: [block("chest", CHEST)],
    });
    mismatch.bot.openBlock = async () => {
      mismatch.bot.calls.push({ method: "openBlock", args: [] });
      mismatch.bot.currentWindow = {
        id: 77,
        type: "minecraft:furnace",
        title: "Furnace",
        slots: Array(39).fill(null),
        inventoryStart: 3,
        inventoryEnd: 39,
        hotbarStart: 30,
        craftingResultSlot: -1,
        selectedItem: null,
        close: () => {
          mismatch.bot.currentWindow = null;
        },
      };
      return mismatch.bot.currentWindow;
    };
    const postOpen = await mismatch.adapter.actions.transfer({
      source: { namespace: "player", slot: 36 },
      destination: { namespace: "window", slot: 0 },
      count: 4,
      container: { position: CHEST, expectedBlock: "chest" },
    });
    assert.equal(postOpen.status, "failed", postOpen.summary);
    assert.equal(postOpen.effectsKnown, true);
    assert.equal(postOpen.stopReason, "unexpected_window");
    assert.match(postOpen.summary, /furnace\.operate/);
    assert.equal(mismatch.bot.currentWindow, null);
    assert.equal(mismatch.bot.calls.filter((c) => c.method === "clickWindow").length, 0);
    await mismatch.adapter.shutdown();
  });

  await t.test("furnace_slot_occupied names slot and recovery guidance without clicking, and enables end-to-end clearing", async () => {
    const occupiedCases = [
      {
        label: "put_input (window:0) with closeContainer: true",
        stepKind: "put_input" as const,
        slotKind: "input",
        slotIndex: 0,
        held: item("egg", 3, 0, 344),
        requested: item("raw_iron", 4, 37, 722),
        closeContainer: true,
        expectedGuidance:
          'clear window:0 first with furnace.operate step { kind: "take_input" } before put_input',
      },
      {
        label: "put_input (window:0) with closeContainer: false",
        stepKind: "put_input" as const,
        slotKind: "input",
        slotIndex: 0,
        held: item("egg", 3, 0, 344),
        requested: item("raw_iron", 4, 37, 722),
        closeContainer: false,
        expectedGuidance:
          'window kept open; clear via { kind: "take_input" } or window.click({ slot: { namespace: "window", slot: 0 }, button: 0, mode: 1 }) or item.transfer without container',
      },
      {
        label: "put_fuel (window:1) with closeContainer: true",
        stepKind: "put_fuel" as const,
        slotKind: "fuel",
        slotIndex: 1,
        held: item("stick", 2, 1, 280),
        requested: item("coal", 4, 37, 263),
        closeContainer: true,
        expectedGuidance:
          'clear window:1 first with furnace.operate step { kind: "take_fuel" } before put_fuel',
      },
      {
        label: "put_fuel (window:1) with closeContainer: false",
        stepKind: "put_fuel" as const,
        slotKind: "fuel",
        slotIndex: 1,
        held: item("stick", 2, 1, 280),
        requested: item("coal", 4, 37, 263),
        closeContainer: false,
        expectedGuidance:
          'window kept open; clear via { kind: "take_fuel" } or window.click({ slot: { namespace: "window", slot: 1 }, button: 0, mode: 1 }) or item.transfer without container',
      },
    ] as const;

    for (const tc of occupiedCases) {
      const { adapter, bot } = await setup({
        items: [tc.requested],
        blocks: [block("furnace", FURNACE)],
      });
      const origOpenBlock = bot.openBlock.bind(bot);
      bot.openBlock = async (target) => {
        const win = await origOpenBlock(target);
        if (bot.currentWindow !== null) {
          bot.currentWindow.slots[tc.slotIndex] = { ...tc.held };
        }
        return win;
      };
      const res = await adapter.actions.furnace({
        position: FURNACE,
        closeContainer: tc.closeContainer,
        steps: [{ kind: tc.stepKind, item: { name: tc.requested.name }, count: 2 }],
      });
      assert.equal(res.status, "partial", `${tc.label}: ${res.summary}`);
      assert.equal(res.stopReason, "furnace_slot_occupied", `${tc.label}: ${res.summary}`);
      assert.ok(
        res.summary.includes(
          `the furnace ${tc.slotKind} slot (window:${tc.slotIndex}) already holds ${tc.held.name} x${tc.held.count} (${tc.expectedGuidance})`
        ),
        `${tc.label}: ${res.summary}`
      );
      assert.equal(
        bot.calls.filter((c) => c.method === "clickWindow").length,
        0,
        `${tc.label}: must not autonomously click or remove items`
      );
      if (tc.closeContainer) {
        assert.equal(bot.currentWindow, null, tc.label);
      } else {
        assert.notEqual(bot.currentWindow, null, tc.label);
      }
      await adapter.shutdown();
    }

    // End-to-end recovery proof: keep furnace open on furnace_slot_occupied,
    // clear window:0 via item.transfer without container, then put_input succeeds.
    const recovery = await setup({
      items: [item("raw_iron", 4, 37, 722)],
      blocks: [block("furnace", FURNACE)],
    });
    const furnaceSlots: Array<FakeItem | null> = [item("egg", 3, 0, 344), null, null];
    let lastFurnaceWindow: ActionFakeBot["currentWindow"] = null;
    const origOpen = recovery.bot.openBlock.bind(recovery.bot);
    recovery.bot.openBlock = async (target) => {
      if (lastFurnaceWindow !== null) {
        for (let i = 0; i < 3; i += 1) {
          const slotItem = lastFurnaceWindow.slots[i];
          furnaceSlots[i] = slotItem === null || slotItem === undefined ? null : { ...slotItem };
        }
      }
      const win = await origOpen(target);
      for (let i = 0; i < 3; i += 1) {
        win.slots[i] = furnaceSlots[i] === null ? null : { ...furnaceSlots[i]! };
      }
      lastFurnaceWindow = win;
      return win;
    };

    const occupied = await recovery.adapter.actions.furnace({
      position: FURNACE,
      closeContainer: false,
      steps: [{ kind: "put_input", item: { name: "raw_iron" }, count: 2 }],
    });
    assert.equal(occupied.status, "partial", occupied.summary);
    assert.equal(occupied.stopReason, "furnace_slot_occupied");
    assert.notEqual(recovery.bot.currentWindow, null);
    assert.equal(recovery.bot.calls.filter((c) => c.method === "clickWindow").length, 0);

    const cleared = await recovery.adapter.actions.transfer({
      source: { namespace: "window", slot: 0 },
      destination: { namespace: "player", slot: 36 },
      count: 3,
    });
    assert.equal(cleared.status, "completed", cleared.summary);
    assert.equal(
      cleared.window?.after.playerSlots.find((s) => s.slot === 36)?.item?.name,
      "egg"
    );
    assert.equal(
      cleared.window?.after.playerSlots.find((s) => s.slot === 36)?.item?.count,
      3
    );
    assert.equal(cleared.window?.after.slots.find((s) => s.slot === 0)?.item, null);

    const loaded = await recovery.adapter.actions.furnace({
      position: FURNACE,
      steps: [{ kind: "put_input", item: { name: "raw_iron" }, count: 2 }],
    });
    assert.equal(loaded.status, "completed", loaded.summary);
    assert.equal(loaded.window?.after.slots.find((s) => s.slot === 0)?.item?.name, "raw_iron");
    assert.equal(loaded.window?.after.slots.find((s) => s.slot === 0)?.item?.count, 2);
    assert.equal(loaded.window?.after.playerSlots.find((s) => s.slot === 37)?.item?.count, 2);
    assert.equal(recovery.bot.currentWindow, null);
    await recovery.adapter.shutdown();

    // Verify smelting stations (furnace, blast_furnace, smoker) still reject
    // item.transfer with container pre-dispatch and include withdrawal guidance.
    for (const station of ["furnace", "blast_furnace", "smoker"] as const) {
      const { adapter, bot } = await setup({
        items: [item("coal", 4, 36, 263)],
        blocks: [block(station, FURNACE)],
      });
      const rejected = await adapter.actions.transfer({
        source: { namespace: "window", slot: 0 },
        destination: { namespace: "player", slot: 37 },
        count: 1,
        container: { position: FURNACE, expectedBlock: station },
      });
      assert.equal(rejected.status, "rejected", `${station}: ${rejected.summary}`);
      assert.equal(rejected.stopReason, "unexpected_window", `${station}: ${rejected.summary}`);
      assert.ok(
        rejected.summary.includes(
          "is a smelting station, not a storage container; use furnace.operate for loading fuel/input (put_input, put_fuel) or withdrawing slots (take_input, take_fuel, take_output)"
        ),
        `${station}: ${rejected.summary}`
      );
      assert.equal(bot.calls.filter((c) => c.method === "openBlock").length, 0, station);
      await adapter.shutdown();
    }

    // End-to-end take_input and take_fuel tests: full-stack, partial-stack,
    // empty/mismatch failure reasons, and single-call clear-then-load swap.
    const takeCases = [
      {
        label: "take_input withdraws full stack and allows immediate put_input in one call",
        initialSlots: [item("sand", 5, 0, 12), null, null] as Array<FakeItem | null>,
        playerItems: [item("raw_iron", 16, 37, 722)],
        steps: [
          { kind: "take_input" as const },
          { kind: "put_input" as const, item: { name: "raw_iron", count: 2 }, count: 2 },
        ],
        expectedStatus: "completed" as const,
        expectedStopReason: null,
        expectedSlot0: { name: "raw_iron", count: 2 },
        expectedSlot1: null,
        expectedPlayerItem: { name: "sand", count: 5 },
      },
      {
        label: "take_fuel withdraws partial count cleanly and leaves remainder in fuel slot",
        initialSlots: [null, item("spruce_planks", 12, 1, 5), null] as Array<FakeItem | null>,
        playerItems: [] as FakeItem[],
        steps: [
          { kind: "take_fuel" as const, item: { name: "spruce_planks", count: 4 }, count: 4 },
        ],
        expectedStatus: "completed" as const,
        expectedStopReason: null,
        expectedSlot0: null,
        expectedSlot1: { name: "spruce_planks", count: 8 },
        expectedPlayerItem: { name: "spruce_planks", count: 4 },
      },
      {
        label: "take_input on empty slot stops with furnace_input_empty without clicking",
        initialSlots: [null, null, null] as Array<FakeItem | null>,
        playerItems: [] as FakeItem[],
        steps: [{ kind: "take_input" as const }],
        expectedStatus: "partial" as const,
        expectedStopReason: "furnace_input_empty",
        expectedSlot0: null,
        expectedSlot1: null,
        expectedPlayerItem: null,
      },
      {
        label: "take_fuel on empty slot stops with furnace_fuel_empty without clicking",
        initialSlots: [null, null, null] as Array<FakeItem | null>,
        playerItems: [] as FakeItem[],
        steps: [{ kind: "take_fuel" as const }],
        expectedStatus: "partial" as const,
        expectedStopReason: "furnace_fuel_empty",
        expectedSlot0: null,
        expectedSlot1: null,
        expectedPlayerItem: null,
      },
      {
        label: "take_input item mismatch stops with furnace_input_mismatch without clicking",
        initialSlots: [item("sand", 5, 0, 12), null, null] as Array<FakeItem | null>,
        playerItems: [] as FakeItem[],
        steps: [{ kind: "take_input" as const, item: { name: "kelp" } }],
        expectedStatus: "partial" as const,
        expectedStopReason: "furnace_input_mismatch",
        expectedSlot0: { name: "sand", count: 5 },
        expectedSlot1: null,
        expectedPlayerItem: null,
      },
      {
        label: "take_fuel item mismatch stops with furnace_fuel_mismatch without clicking",
        initialSlots: [null, item("spruce_planks", 6, 1, 5), null] as Array<FakeItem | null>,
        playerItems: [] as FakeItem[],
        steps: [{ kind: "take_fuel" as const, item: { name: "coal" } }],
        expectedStatus: "partial" as const,
        expectedStopReason: "furnace_fuel_mismatch",
        expectedSlot0: null,
        expectedSlot1: { name: "spruce_planks", count: 6 },
        expectedPlayerItem: null,
      },
    ] as const;

    for (const tc of takeCases) {
      const { adapter, bot } = await setup({
        items: tc.playerItems,
        blocks: [block("furnace", FURNACE)],
      });
      const origOpenBlock = bot.openBlock.bind(bot);
      bot.openBlock = async (target) => {
        const win = await origOpenBlock(target);
        for (let i = 0; i < 3; i += 1) {
          win.slots[i] = tc.initialSlots[i] === null ? null : { ...tc.initialSlots[i]! };
        }
        return win;
      };
      const res = await adapter.actions.furnace({
        position: FURNACE,
        steps: tc.steps,
      });
      assert.equal(res.status, tc.expectedStatus, `${tc.label}: ${res.summary}`);
      assert.equal(res.stopReason, tc.expectedStopReason, `${tc.label}: ${res.summary}`);
      const slot0 = res.window?.after.slots.find((s) => s.slot === 0)?.item ?? null;
      const slot1 = res.window?.after.slots.find((s) => s.slot === 1)?.item ?? null;
      if (tc.expectedSlot0 === null) {
        assert.equal(slot0, null, tc.label);
      } else {
        assert.equal(slot0?.name, tc.expectedSlot0.name, tc.label);
        assert.equal(slot0?.count, tc.expectedSlot0.count, tc.label);
      }
      if (tc.expectedSlot1 === null) {
        assert.equal(slot1, null, tc.label);
      } else {
        assert.equal(slot1?.name, tc.expectedSlot1.name, tc.label);
        assert.equal(slot1?.count, tc.expectedSlot1.count, tc.label);
      }
      if (tc.expectedPlayerItem !== null) {
        const held = res.window?.after.playerSlots.find(
          (s) => s.item?.name === tc.expectedPlayerItem.name
        )?.item;
        assert.equal(held?.count, tc.expectedPlayerItem.count, tc.label);
      } else if (tc.expectedStatus === "partial") {
        assert.equal(
          bot.calls.filter((c) => c.method === "clickWindow").length,
          0,
          `${tc.label}: rejected take step must not click`
        );
      }
      await adapter.shutdown();
    }
  });
});

test("craft reuses a destination slot completely vacated by its own ingredients in a full 36-slot inventory and clarifies destination_mismatch and toss auto-pickup", async (t) => {
  const fullStoneSlots = Array.from({ length: 35 }, (_, i) =>
    item("stone", 64, 9 + i, 103)
  );
  const fourPlankRecipe = [
    {
      inShape: [
        [{ id: 100 }, { id: 100 }],
        [{ id: 100 }, { id: 100 }],
      ],
      result: { id: 101, count: 1 },
    },
  ];

  for (const explicitDest of [false, true]) {
    await t.test(`full inventory craft (${explicitDest ? "explicit" : "omitted"} destination)`, async () => {
      const { adapter, bot } = await setup({
        items: [
          ...fullStoneSlots.slice(0, 34),
          item("oak_planks", 4, 43, 100),
          item("oak_planks", 4, 44, 100),
        ],
        recipes: fourPlankRecipe,
      });
      const res = await adapter.actions.craft({
        result: { name: "stick" },
        executions: 1,
        ...(explicitDest ? { destination: { namespace: "player", slot: 44 } } : {}),
      });
      assert.equal(res.status, "completed", res.summary);
      if (explicitDest) {
        assert.equal(bot.inventory.slots[44]?.name, "stick");
        assert.equal(bot.inventory.slots[44]?.count, 1);
        assert.equal(bot.inventory.slots[43]?.name, "oak_planks");
        assert.equal(bot.inventory.slots[43]?.count, 4);
      } else {
        assert.equal(bot.inventory.slots[43]?.name, "stick");
        assert.equal(bot.inventory.slots[43]?.count, 1);
      }
      assert.equal(res.effectAccounting?.consumed[0]?.delta, -4);
      assert.equal(res.effectAccounting?.produced[0]?.delta, 1);
      await adapter.shutdown();
    });
  }

  await t.test("non-vacated occupied destination suggests omitting destination and toss notes 0.5s pickup", async () => {
    const { adapter } = await setup({
      items: [item("stone", 64, 10, 103), item("oak_planks", 4, 44, 100)],
      recipes: fourPlankRecipe,
    });
    const mismatch = await adapter.actions.craft({
      result: { name: "stick" },
      executions: 1,
      destination: { namespace: "player", slot: 10 },
    });
    assert.equal(mismatch.status, "rejected");
    assert.equal(mismatch.stopReason, "destination_mismatch");
    assert.match(mismatch.summary, /omit destination to auto-select an empty\/freed slot/);

    const tossed = await adapter.actions.toss({
      slot: { namespace: "player", slot: 10 },
      count: 64,
      item: { name: "stone" },
    });
    assert.equal(tossed.status, "completed", tossed.summary);
    assert.match(tossed.summary, /0\.5s/);
    await adapter.shutdown();
  });
});

test("container transfers diagnose shulker opening and chest lid blockers before opening", async (t) => {
  const above = { x: 2, y: 65, z: 0 };
  const partner = { x: 3, y: 64, z: 0 };
  const cat = {
    ...VILLAGER,
    name: "cat",
    position: { x: 2.5, y: 65.5, z: 0.5 },
    metadata: Array<number | undefined>(18).fill(undefined).fill(0x01, 17),
  };
  const cases: readonly {
    label: string;
    name: string;
    blocks?: readonly ReturnType<typeof block>[];
    props?: Record<string, string>;
    entities?: readonly (Omit<typeof cat, "metadata"> & {
      metadata?: readonly (number | undefined)[];
      sitting?: boolean;
      isSitting?: boolean;
      pose?: string;
    })[];
    message?: RegExp;
  }[] = [
    { label: "default up into stone", name: "shulker_box", blocks: [block("stone", above)], message: /shulker_box at \(2,64,0\).*stone at \(2,65,0\).*up opening/ },
    {
      label: "north into stone",
      name: "blue_shulker_box",
      props: { facing: "north" },
      blocks: [{ ...block("stone", { x: 2, y: 64, z: -1 }), shapes: [[0, 0, 0, 1, 1, 1]] }],
      message: /blue_shulker_box at \(2,64,0\).*stone at \(2,64,-1\).*north opening/,
    },
    { label: "down into top slab", name: "shulker_box", props: { facing: "down" }, blocks: [{ ...block("oak_slab", { x: 2, y: 63, z: 0 }), shapes: [[0, 0.5, 0, 1, 1, 1]] }], message: /oak_slab at \(2,63,0\).*down opening/ },
    { label: "up into bottom slab", name: "shulker_box", props: { facing: "up" }, blocks: [{ ...block("oak_slab", above), shapes: [[0, 0, 0, 1, 0.5, 1]] }], message: /oak_slab at \(2,65,0\).*up opening/ },
    { label: "up under top slab", name: "blue_shulker_box", props: { facing: "up" }, blocks: [{ ...block("oak_slab", above), shapes: [[0, 0.5, 0, 1, 1, 1]] }] },
    { label: "up into air", name: "shulker_box", props: { facing: "unrecognized" }, blocks: [block("air", above)] },
    {
      label: "east past a zero-volume shape",
      name: "shulker_box",
      props: { facing: "east" },
      blocks: [{ ...block("stone", partner), shapes: [[0, 0, 0, 0, 1, 1], [0.5, 0, 0, 1, 1, 1]] }],
    },
    {
      label: "west into partial collision",
      name: "shulker_box",
      props: { facing: "west" },
      blocks: [{ ...block("stone", { x: 1, y: 64, z: 0 }), shapes: [[0.5, 0, 0, 1, 1, 1]] }],
      message: /stone at \(1,64,0\).*west opening/,
    },
    {
      label: "south into partial collision",
      name: "shulker_box",
      props: { facing: "south" },
      blocks: [{ ...block("stone", { x: 2, y: 64, z: 1 }), shapes: [[0, 0, 0, 1, 1, 0.5]] }],
      message: /stone at \(2,64,1\).*south opening/,
    },
    { label: "sitting cat on a chest", name: "chest", entities: [cat], message: /chest at \(2,64,0\).*sitting cat.*blocks the lid/ },
    {
      label: "sitting cat on the connected half",
      name: "trapped_chest",
      props: { facing: "north", type: "left" },
      blocks: [block("trapped_chest", partner, { props: { facing: "north", type: "right" } })],
      entities: [{ ...cat, position: { ...cat.position, x: 3.5 } }],
      message: /sitting cat.*blocks the lid.*connected half at \(3,64,0\)/,
    },
    { label: "standing tamed cat", name: "chest", entities: [{ ...cat, metadata: [...cat.metadata.slice(0, 17), 0x04] }] },
    { label: "cat with unknown sitting state", name: "chest", entities: [{ ...cat, metadata: [] }] },
    { label: "invalid sitting cat", name: "chest", entities: [{ ...cat, isValid: false }] },
    { label: "cat at the edge of the adjacent cell", name: "chest", entities: [{ ...cat, position: { ...cat.position, x: 3 } }] },
    ...([{ sitting: true }, { isSitting: true }, { pose: "sitting" }].map((state) => ({
      label: `ender chest with cat reporting ${Object.keys(state)[0]}`,
      name: "ender_chest",
      entities: [{ ...cat, metadata: undefined, ...state }],
      message: /ender_chest at \(2,64,0\).*sitting cat.*blocks the lid/,
    }))),
    { label: "redstone block above chest", name: "chest", blocks: [{ ...block("redstone_block", above), shapes: [[0, 0, 0, 1, 1, 1]] }] },
    { label: "soul sand above chest", name: "chest", blocks: [{ ...block("soul_sand", above), shapes: [[0, 0, 0, 1, 0.875, 1]] }], message: /solid block soul_sand at \(2,65,0\) blocks the lid/ },
  ];

  for (const { label, name, props, blocks, entities, message } of cases) {
    await t.test(label, async (t) => {
      const { adapter, bot } = await setup({
        items: [item("stone", 4, 36, 103)],
        blocks: [block(name, CHEST, { props }), ...(blocks ?? [])],
        entities,
      });
      t.after(() => adapter.shutdown());
      if (name.endsWith("shulker_box")) {
        // Shulkers use the same slot layout as the fake's single-chest window.
        const open = bot.openBlock.bind(bot);
        bot.openBlock = (target) => open({ ...target, name: "chest" });
      }
      const result = await adapter.actions.transfer({
        source: { namespace: "player", slot: 36 },
        destination: { namespace: "window", slot: 0 },
        count: 2,
        container: { position: CHEST, expectedBlock: name },
      });
      if (message === undefined) {
        assert.equal(result.status, "completed", result.summary);
      } else {
        assert.equal(result.status, "rejected", result.summary);
        assert.equal(result.stopReason, "container_blocked", result.summary);
        assert.match(result.summary, message);
        assert.equal(bot.calls.some(({ method }) => method === "openBlock" || method === "clickWindow"), false);
      }
    });
  }
});

test("container transfers diagnose SDK open failures using fresh target observations", async (t) => {
  const timeout = "Event windowOpen did not fire within timeout of 20000ms";
  for (const { label, change, detail, reason, message } of [
    { label: "windowOpen timeout", detail: timeout, reason: "window_unavailable", message: /server did not open the chest window at \(2,64,0\) before timeout.*server lag.*20000ms/ },
    { label: "blocker appeared", change: block("stone", { x: 2, y: 65, z: 0 }), detail: timeout, reason: "container_blocked", message: /stone at \(2,65,0\) blocks the lid/ },
    { label: "target changed", change: block("air", CHEST), detail: timeout, reason: "target_mismatch", message: /air.*expected chest at \(2,64,0\)/ },
    { label: "other SDK error", detail: "open packet write failed", reason: "sdk_error", message: /open packet write failed/ },
  ]) {
    await t.test(label, async (t) => {
      const { adapter, bot } = await setup({
        items: [item("stone", 4, 36, 103)],
        blocks: [block("chest", CHEST)],
      });
      t.after(() => adapter.shutdown());
      bot.openBlock = async () => {
        if (change !== undefined) bot.setBlock(change);
        throw new Error(detail);
      };
      const result = await adapter.actions.transfer({
        source: { namespace: "player", slot: 36 },
        destination: { namespace: "window", slot: 0 },
        count: 2,
        container: { position: CHEST, expectedBlock: "chest" },
      });
      assert.equal(result.stopReason, reason, result.summary);
      assert.match(result.summary, message);
      if (change !== undefined) {
        assert.equal(result.status, "unknown", result.summary);
        assert.equal(result.effectsKnown, false);
      }
      assert.equal(bot.calls.some(({ method }) => method === "clickWindow"), false);
    });
  }
});

test("container transfers diagnose solid chest lid obstructions before opening (INC-046)", async (t) => {
  const ABOVE = { x: CHEST.x, y: CHEST.y + 1, z: CHEST.z };
  const PARTNER = { x: CHEST.x + 1, y: CHEST.y, z: CHEST.z };
  const PARTNER_ABOVE = { x: PARTNER.x, y: PARTNER.y + 1, z: PARTNER.z };

  const cases: readonly {
    readonly label: string;
    readonly containerBlock: string;
    readonly blocks: readonly ReturnType<typeof block>[];
    readonly expectBlocked: boolean;
    readonly summaryMatch?: RegExp;
  }[] = [
    {
      label: "single chest blocked by solid stone directly above",
      containerBlock: "chest",
      blocks: [block("chest", CHEST), block("stone", ABOVE)],
      expectBlocked: true,
      summaryMatch: /chest at \(2,64,0\) cannot open because solid block stone at \(2,65,0\) blocks the lid above it/,
    },
    {
      label: "ender_chest blocked by double oak_slab above",
      containerBlock: "ender_chest",
      blocks: [
        block("ender_chest", CHEST),
        block("oak_slab", ABOVE, { props: { type: "double" }, shapes: [[0, 0, 0, 1, 1, 1]] }),
      ],
      expectBlocked: true,
      summaryMatch: /ender_chest at \(2,64,0\) cannot open because solid block oak_slab at \(2,65,0\)/,
    },
    {
      label: "trapped_chest blocked by stub double oak_slab (no shapes array)",
      containerBlock: "trapped_chest",
      blocks: [
        block("trapped_chest", CHEST),
        block("oak_slab", ABOVE, { props: { type: "double" } }),
      ],
      expectBlocked: true,
      summaryMatch: /trapped_chest at \(2,64,0\) cannot open because solid block oak_slab at \(2,65,0\)/,
    },
    {
      label: "double chest left half blocked by granite above connected right half",
      containerBlock: "chest",
      blocks: [
        block("chest", CHEST, { props: { facing: "north", type: "left" } }),
        block("air", ABOVE, { boundingBox: "empty" }),
        block("chest", PARTNER, { props: { facing: "north", type: "right" } }),
        block("granite", PARTNER_ABOVE),
      ],
      expectBlocked: true,
      summaryMatch: /solid block granite at \(3,65,0\) blocks the lid above its connected half at \(3,64,0\)/,
    },
    {
      label: "double chest right half facing south blocked by diorite above connected left half",
      containerBlock: "chest",
      blocks: [
        block("chest", CHEST, { props: { facing: "south", type: "right" } }),
        block("air", ABOVE, { boundingBox: "empty" }),
        block("chest", PARTNER, { props: { facing: "south", type: "left" } }),
        block("diorite", PARTNER_ABOVE),
      ],
      expectBlocked: true,
      summaryMatch: /solid block diorite at \(3,65,0\) blocks the lid above its connected half at \(3,64,0\)/,
    },
    {
      label: "chest under transparent glass is allowed",
      containerBlock: "chest",
      blocks: [
        block("chest", CHEST),
        Object.assign(block("glass", ABOVE, { shapes: [[0, 0, 0, 1, 1, 1]] }), { transparent: true }),
      ],
      expectBlocked: false,
    },
    {
      label: "chest under bottom oak_slab (non-full shape) is allowed",
      containerBlock: "chest",
      blocks: [
        block("chest", CHEST),
        block("oak_slab", ABOVE, { props: { type: "bottom" }, shapes: [[0, 0, 0, 1, 0.5, 1]] }),
      ],
      expectBlocked: false,
    },
    {
      label: "chest under acacia_stairs is allowed",
      containerBlock: "chest",
      blocks: [block("chest", CHEST), block("acacia_stairs", ABOVE)],
      expectBlocked: false,
    },
    {
      label: "chest under another chest is allowed",
      containerBlock: "chest",
      blocks: [block("chest", CHEST), block("chest", ABOVE)],
      expectBlocked: false,
    },
    {
      label: "chest under non-conductive glowstone is allowed",
      containerBlock: "chest",
      blocks: [block("chest", CHEST), block("glowstone", ABOVE, { shapes: [[0, 0, 0, 1, 1, 1]] })],
      expectBlocked: false,
    },
    {
      label: "barrel under solid stone is allowed (no upward lid)",
      containerBlock: "barrel",
      blocks: [block("barrel", CHEST), block("stone", ABOVE)],
      expectBlocked: false,
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.label, async (t) => {
      const { adapter, bot } = await setup({
        items: [item("stone", 4, 36, 103)],
        blocks: scenario.blocks,
        containers: { [`${CHEST.x},${CHEST.y},${CHEST.z}`]: Array(27).fill(null) },
      });
      t.after(() => adapter.shutdown());
      const res = await adapter.actions.transfer({
        source: { namespace: "player", slot: 36 },
        destination: { namespace: "window", slot: 0 },
        count: 2,
        container: { position: CHEST, expectedBlock: scenario.containerBlock },
      });
      if (scenario.expectBlocked) {
        assert.equal(res.status, "rejected", res.summary);
        assert.equal(res.stopReason, "container_blocked", res.summary);
        assert.match(res.summary, scenario.summaryMatch!);
        assert.equal(bot.calls.filter((call) => call.method === "openBlock").length, 0);
        assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);
        assert.equal(bot.inventory.slots[36]?.count, 4);
      } else {
        assert.equal(res.status, "completed", res.summary);
        assert.equal(
          res.window?.after.playerSlots.find((slot) => slot.slot === 36)?.item?.count,
          2
        );
        assert.equal(
          res.window?.after.slots.find((slot) => slot.slot === 0)?.item?.count,
          2
        );
      }
    });
  }
});

test("interact rejects blocked containers before changing the held item or activating", async (t) => {
  const chest = block("chest", CHEST);
  const cases = [
    {
      label: "solid block above a chest",
      target: chest,
      obstruction: block("stone", { x: 2, y: 65, z: 0 }),
      summary: /solid block stone at \(2,65,0\) blocks the lid above it/,
    },
    {
      label: "solid block in the shulker box's facing direction",
      target: block("blue_shulker_box", CHEST, { props: { facing: "east" } }),
      obstruction: block("stone", { x: 3, y: 64, z: 0 }),
      summary: /stone at \(3,64,0\) blocks its east opening/,
    },
    {
      label: "sitting cat above a chest",
      target: chest,
      entities: [{
        ...VILLAGER,
        name: "cat",
        position: { x: 2.5, y: 65.5, z: 0.5 },
        metadata: Array<number | undefined>(18).fill(undefined).fill(0x01, 17),
      }],
      summary: /a sitting cat blocks the lid/,
    },
  ];
  for (const { label, target, obstruction, entities, summary } of cases) {
    await t.test(label, async (t) => {
      const { adapter, bot } = await setup({
        items: [item("stone", 1, 37, 103)],
        blocks: obstruction === undefined ? [target] : [target, obstruction],
        entities,
      });
      t.after(() => adapter.shutdown());
      const activateBlock = t.mock.method(bot, "activateBlock", async () => {});
      const equip = t.mock.method(bot, "equip");
      const selectHotbarSlot = t.mock.method(bot, "setQuickBarSlot");

      const res = await adapter.actions.interact({
        target: { kind: "block", position: CHEST, expectedBlock: target.name },
        item: "stone",
        inventorySlot: 37,
      });

      assert.equal(res.status, "rejected", res.summary);
      assert.equal(res.stopReason, "container_blocked", res.summary);
      assert.match(res.summary, summary);
      assert.equal(activateBlock.mock.callCount(), 0);
      assert.equal(equip.mock.callCount(), 0);
      assert.equal(selectHotbarSlot.mock.callCount(), 0);
    });
  }
});

test("interact reports a blocker that appears during activation without opening a window", async (t) => {
  const { adapter, bot } = await setup({
    blocks: [block("blue_shulker_box", CHEST, { props: { facing: "east" } })],
  });
  t.after(() => adapter.shutdown());
  const activateBlock = t.mock.method(bot, "activateBlock", async () => {
    bot.setBlock(block("stone", { x: 3, y: 64, z: 0 }));
  });

  const res = await adapter.actions.interact({
    target: { kind: "block", position: CHEST, expectedBlock: "blue_shulker_box" },
    item: null,
  });

  assert.equal(res.status, "unknown", res.summary);
  assert.equal(res.stopReason, "effect_unconfirmed", res.summary);
  assert.match(res.summary, /stone at \(3,64,0\) blocks its east opening/);
  assert.equal(activateBlock.mock.callCount(), 1);
});

test("craft destination_capacity reports mergeable partial stacks without mutating inventory (INC-046)", async () => {
  const filler = Array.from({ length: 30 }, (_, offset) =>
    item("stone", 64, 9 + offset, 103)
  );
  const { adapter, bot } = await setup({
    items: [
      ...filler,
      // Two partial stacks that merge to free 1 slot (4 + 12 = 16 <= 64)
      item("oak_planks", 4, 39, 100),
      item("oak_planks", 12, 40, 100),
      // Two partial stacks whose total still needs 2 slots (40 + 40 = 80 > 64) — must NOT be listed
      item("dirt", 40, 41, 3),
      item("dirt", 40, 42, 3),
      // Two non-stackable tools (stackSize=1) — must NOT be listed
      item("stick", 1, 43, 101),
      item("stick", 1, 44, 101),
    ],
    recipes: [{ inShape: [[{ id: 100 }]], result: { id: 101, count: 1 } }],
  });
  (bot.registry.items as Record<number, { name: string; stackSize?: number }>)[101] = {
    name: "stick",
    stackSize: 1,
  };

  const res = await adapter.actions.craft({
    result: { name: "stick" },
    executions: 1,
  });
  assert.equal(res.status, "rejected", res.summary);
  assert.equal(res.stopReason, "destination_capacity", res.summary);
  assert.match(res.summary, /mergeable partial stacks in inventory: oak_planks \(slots 39, 40\)/);
  assert.doesNotMatch(res.summary, /\bdirt\b/);
  assert.doesNotMatch(res.summary, /\bstick \(slots/);
  assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);
  assert.equal(bot.inventory.slots[39]?.count, 4);
  assert.equal(bot.inventory.slots[40]?.count, 12);
  await adapter.shutdown();
});

test("interact observes persistent container windows without moving items", async (t) => {
  for (const occupied of [true, false]) {
    await t.test(occupied ? "occupied then emptied" : "empty", async (t) => {
      const contents: (FakeItem | null)[] = Array(27).fill(null);
      if (occupied) contents[24] = item("obsidian", 3, 24, 49);
      const { adapter, bot } = await setup({ blocks: [block("chest", CHEST)], containers: { "2,64,0": contents } });
      t.after(() => adapter.shutdown());
      bot.activateBlock = async (target) => { await bot.openBlock(target); };
      const interact = () => adapter.actions.interact({ target: { kind: "block", position: CHEST, expectedBlock: "chest" }, item: null });
      const result = await interact();
      assert.match(result.summary, occupied ? /container slots:.*w24:obsidian x3/ : /container slots: empty \(free: w0\.\.w26\)/);
      assert.equal(adapter.readContainerFacts()[0]?.slots[24]?.item?.name ?? null, occupied ? "obsidian" : null);
      assert.equal(bot.currentWindow, null);
      assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);
      if (occupied) {
        contents[24] = null;
        const emptied = await interact();
        assert.match(emptied.summary, /container slots: empty \(free: w0\.\.w26\)/);
        assert.equal(adapter.readContainerFacts()[0]?.slots[24]?.item ?? null, null);
        contents[24] = item("obsidian", 3, 24, 49);
        bot.syncWindow = async () => { throw new Error("sync failed"); };
        const failed = await interact();
        assert.doesNotMatch(failed.summary, /container slots:/);
        assert.equal(adapter.readContainerFacts()[0]?.slots[24]?.item ?? null, null);
        assert.equal(bot.currentWindow, null);
        assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);
      }
    });
  }
  await t.test("crafting table keeps the existing summary and records no fact", async (t) => {
    const { adapter, bot } = await setup({ blocks: [block("crafting_table", TABLE)] });
    t.after(() => adapter.shutdown());
    bot.activateBlock = async (target) => { await bot.openBlock(target); };
    const result = await adapter.actions.interact({ target: { kind: "block", position: TABLE, expectedBlock: "crafting_table" }, item: null });
    assert.equal(result.summary, "interact opened crafting_table window at (2,64,0) and closed it (use craft.recipe / furnace.operate / item.transfer with top-level container: { position, expectedBlock } directly for station operations)");
    assert.deepEqual(adapter.readContainerFacts(), []);
    assert.equal(bot.currentWindow, null);
    assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);
  });
  for (const scenario of ["abort", "window closes"] as const) {
    await t.test(`${scenario} during sync preserves the previous fact`, async (t) => {
      const contents: (FakeItem | null)[] = Array(27).fill(null);
      contents[24] = item("obsidian", 3, 24, 49);
      const { adapter, bot } = await setup({ blocks: [block("chest", CHEST)], containers: { "2,64,0": contents } });
      t.after(() => adapter.shutdown());
      bot.activateBlock = async (target) => { await bot.openBlock(target); };
      const target = { kind: "block", position: CHEST, expectedBlock: "chest" } as const;
      await adapter.actions.interact({ target, item: null });
      const previous = adapter.readContainerFacts();
      assert.equal(previous[0]?.slots[24]?.item?.name, "obsidian");
      contents[24] = null;
      const controller = new AbortController();
      bot.syncWindow = () => {
        if (scenario === "abort") {
          queueMicrotask(() => controller.abort());
          return new Promise<void>(() => {});
        }
        bot.closeWindow();
        return Promise.resolve();
      };
      const result = await adapter.actions.interact({ target, item: null, signal: controller.signal });
      assert.deepEqual(adapter.readContainerFacts(), previous);
      assert.doesNotMatch(result.summary, /container slots:/);
      if (scenario === "abort") {
        assert.ok(result.diagnostics?.some((line) => line.includes("interruption (aborted)")), JSON.stringify(result));
      }
      assert.equal(bot.currentWindow, null);
      assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);
    });
  }
  for (const name of ["furnace", "blast_furnace", "smoker"]) {
    await t.test(`${name} captures slots after sync`, async (t) => {
      const { adapter, bot } = await setup({ blocks: [block(name, CHEST)] });
      t.after(() => adapter.shutdown());
      bot.activateBlock = async (target) => { await bot.openBlock(target); };
      bot.syncWindow = async () => { bot.currentWindow!.slots[0] = item("iron_ore", 2, 0, 15); };
      const result = await adapter.actions.interact({ target: { kind: "block", position: CHEST, expectedBlock: name }, item: null });
      assert.match(result.summary, /container slots:.*w0:iron_ore x2/);
      assert.equal(adapter.readContainerFacts()[0]?.slots[0]?.item?.name, "iron_ore");
      assert.equal(bot.currentWindow, null);
      assert.equal(bot.calls.filter((call) => call.method === "clickWindow").length, 0);
    });
  }
});

test("container ledger updates post-operation state for furnace.operate, item.merge, open-window click/transfer, and deduplicates 54-slot double chests", async (t) => {
  await t.test("furnace.operate take_output, put_input, and follow-up window.click sync the container ledger", async (sub) => {
    const furnaceSlots: (FakeItem | null)[] = [
      null,
      item("coal", 4, 1, 263),
      item("iron_ingot", 5, 2, 265),
    ];
    const { adapter, bot } = await setup({
      blocks: [block("furnace", FURNACE)],
      items: [item("raw_iron", 3, 20, 769)],
    });
    sub.after(() => adapter.shutdown());
    bot.openFurnace = async (target) => {
      const win = await bot.openBlock(target);
      for (let i = 0; i < 3; i += 1) win.slots[i] = furnaceSlots[i] ? { ...furnaceSlots[i]!, slot: i } : null;
      const origClose = win.close;
      win.close = () => {
        for (let i = 0; i < 3; i += 1) furnaceSlots[i] = win.slots[i] ? { ...win.slots[i]!, slot: i } : null;
        origClose?.();
      };
      return win;
    };

    // 1. take_output clears w2 in ledger instead of leaving pre-open iron_ingot x5.
    const took = await adapter.actions.furnace({
      position: FURNACE,
      steps: [{ kind: "take_output" }],
    });
    assert.equal(took.status, "completed", took.summary);
    assert.equal(adapter.readContainerFacts()[0]?.slots[2]?.item, null);
    assert.equal(adapter.readContainerFacts()[0]?.slots[1]?.item?.count, 4);

    // 2. put_input with closeContainer: false records w0: raw_iron x3, and follow-up window.click (mode 1) clears w0 in ledger.
    const loaded = await adapter.actions.furnace({
      position: FURNACE,
      closeContainer: false,
      steps: [{ kind: "put_input", item: { name: "raw_iron" }, count: 3 }],
    });
    assert.equal(loaded.status, "completed", loaded.summary);
    assert.deepEqual(
      { name: adapter.readContainerFacts()[0]?.slots[0]?.item?.name, count: adapter.readContainerFacts()[0]?.slots[0]?.item?.count },
      { name: "raw_iron", count: 3 }
    );

    const cleared = await adapter.actions.windowClick({
      slot: { namespace: "window", slot: 0 },
      button: 0,
      mode: 1,
    });
    assert.equal(cleared.status, "completed", cleared.summary);
    assert.equal(adapter.readContainerFacts()[0]?.slots[0]?.item, null);

    // 3. When syncWindow fails (click_sync_unconfirmed), unconfirmed click state is NOT promoted to verified ledger fact.
    bot.syncWindow = async () => { throw new Error("sync failed"); };
    const unconfirmed = await adapter.actions.windowClick({
      slot: { namespace: "window", slot: 1 },
      button: 0,
      mode: 1,
    });
    assert.equal(unconfirmed.status, "unknown");
    assert.equal(unconfirmed.stopReason, "click_sync_unconfirmed");
    assert.equal(adapter.readContainerFacts()[0]?.slots[1]?.item?.count, 4);
  });

  await t.test("item.merge with container and follow-up container-less item.transfer sync the ledger", async (sub) => {
    const chestSlots: (FakeItem | null)[] = Array(27).fill(null);
    chestSlots[0] = item("cobblestone", 10, 0, 4);
    chestSlots[1] = item("torch", 6, 1, 50);
    const { adapter } = await setup({
      blocks: [block("chest", CHEST)],
      containers: { "2,64,0": chestSlots },
      items: [item("cobblestone", 12, 36, 4)],
    });
    sub.after(() => adapter.shutdown());

    const merged = await adapter.actions.merge({
      container: { position: CHEST, expectedBlock: "chest" },
      closeContainer: false,
      sources: [{ namespace: "window", slot: 0 }],
      destination: { namespace: "player", slot: 36 },
      item: { name: "cobblestone" },
    });
    assert.equal(merged.status, "completed", merged.summary);
    assert.equal(adapter.readContainerFacts()[0]?.slots[0]?.item, null);
    assert.equal(adapter.readContainerFacts()[0]?.slots[1]?.item?.count, 6);

    const transferred = await adapter.actions.transfer({
      source: { namespace: "window", slot: 1 },
      destination: { namespace: "player", slot: 37 },
      count: 4,
      closeContainer: true,
    });
    assert.equal(transferred.status, "completed", transferred.summary);
    assert.equal(adapter.readContainerFacts()[0]?.slots[1]?.item?.count, 2);
  });

  await t.test("opening both halves of a 54-slot double chest deduplicates the partner half in the ledger", async (sub) => {
    const leftPos = { x: 2, y: 64, z: 0 };
    const rightPos = { x: 3, y: 64, z: 0 };
    const doubleSlots: (FakeItem | null)[] = Array(54).fill(null);
    doubleSlots[8] = item("gold_block", 6, 8, 41);
    doubleSlots[42] = item("gold_block", 10, 42, 41);
    const { adapter, bot } = await setup({
      blocks: [
        block("chest", leftPos, { props: { facing: "north", type: "left" } }),
        block("chest", rightPos, { props: { facing: "north", type: "right" } }),
      ],
      containers: {
        "2,64,0": doubleSlots,
        "3,64,0": doubleSlots,
      },
    });
    sub.after(() => adapter.shutdown());
    bot.activateBlock = async (target) => { await bot.openBlock(target); };

    await adapter.actions.interact({
      target: { kind: "block", position: leftPos, expectedBlock: "chest" },
      item: null,
    });
    assert.deepEqual(adapter.readContainerFacts().map((f) => f.position), [leftPos]);

    await adapter.actions.interact({
      target: { kind: "block", position: rightPos, expectedBlock: "chest" },
      item: null,
    });
    assert.deepEqual(adapter.readContainerFacts().map((f) => f.position), [rightPos]);
  });

  await t.test("furnace close emits window 'close' and detaches mineflayer craft_progress_bar listeners on normal and remote close", async (sub) => {
    const client = new EventEmitter();
    const { adapter, bot } = await setup({
      blocks: [block("furnace", FURNACE)],
      items: [item("raw_iron", 16, 20, 769)],
    });
    sub.after(() => adapter.shutdown());

    let simulateRemoteCloseOnNextClick = false;
    bot.openFurnace = async (target) => {
      const win = await bot.openBlock(target);
      const emitter = new EventEmitter();
      const onProgress = () => {};
      client.on("craft_progress_bar", onProgress);
      emitter.once("close", () => {
        client.removeListener("craft_progress_bar", onProgress);
      });
      const origClose = win.close;
      win.close = () => {
        origClose?.();
        emitter.emit("close");
      };
      (win as unknown as { emit: (event: string) => boolean }).emit = (event: string) =>
        emitter.emit(event);
      return win;
    };

    // 1. 12 consecutive furnace operations must leave 0 craft_progress_bar listeners (no MaxListenersExceededWarning).
    for (let i = 0; i < 12; i += 1) {
      const res = await adapter.actions.furnace({
        position: FURNACE,
        steps: [{ kind: "put_input", item: { name: "raw_iron" }, count: 1 }],
      });
      assert.equal(res.status, "completed", `iteration ${i}: ${res.summary}`);
      assert.equal(client.listenerCount("craft_progress_bar"), 0, `leaked listener after iteration ${i}`);
    }

    // 2. If server closes the furnace window remotely (clearing bot.currentWindow without emitting window 'close'),
    //    closeIfActive still emits 'close' on the window so the craft_progress_bar listener is detached.
    const origClick = bot.clickWindow.bind(bot);
    bot.clickWindow = async (slot, mouseButton, mode) => {
      await origClick(slot, mouseButton, mode);
      if (simulateRemoteCloseOnNextClick) {
        simulateRemoteCloseOnNextClick = false;
        bot.currentWindow = null;
      }
    };
    simulateRemoteCloseOnNextClick = true;
    await adapter.actions.furnace({
      position: FURNACE,
      steps: [{ kind: "put_input", item: { name: "raw_iron" }, count: 1 }],
    });
    assert.equal(client.listenerCount("craft_progress_bar"), 0, "leaked listener after server-side remote close");
  });
});

test("furnace wait_output fast-fails stalled smelting with factual slot/telemetry evidence and avoids false same-item window:2 blame", async (t) => {
  const stallCases = [
    {
      name: "omitted wait item with incompatible preexisting output aborts in 2.5s instead of hanging",
      station: "furnace" as const,
      slots: [item("cobblestone", 3, 0, 4), item("coal", 2, 1, 263), item("iron_ingot", 1, 2, 265)] as const,
      fuel: 0,
      progress: 0,
      step: { kind: "wait_output" as const, count: 2, timeoutMs: 30_000 },
      expectedStopReason: "furnace_not_smelting",
      expectMatch: /made no smelting progress for 2500ms.*input: cobblestone x3, fuel: coal x2, output: iron_ingot x1, burn: 0%, progress: 0%.*output slot window:2 holds iron_ingot x1 \(a different item in window:2 blocks smelting/,
      forbidMatch: null as RegExp | null,
    },
    {
      name: "empty input slot aborts fast with furnace_input_empty",
      station: "furnace" as const,
      slots: [null, item("coal", 2, 1, 263), null] as const,
      fuel: 0,
      progress: 0,
      step: { kind: "wait_output" as const, count: 1, timeoutMs: 30_000 },
      expectedStopReason: "furnace_input_empty",
      expectMatch: /input slot \(window:0\) is empty.*burn: 0%, progress: 0%/,
      forbidMatch: /window:2.*blocks smelting/,
    },
    {
      name: "empty fuel slot when unlit aborts fast with furnace_no_fuel",
      station: "furnace" as const,
      slots: [item("raw_iron", 3, 0, 110), null, null] as const,
      fuel: 0,
      progress: 0,
      step: { kind: "wait_output" as const, count: 1, timeoutMs: 30_000 },
      expectedStopReason: "furnace_no_fuel",
      expectMatch: /not lit and fuel slot \(window:1\) is empty.*put_fuel/,
      forbidMatch: /window:2.*blocks smelting/,
    },
    {
      name: "full 64-item output stack aborts fast with furnace_output_occupied",
      station: "furnace" as const,
      slots: [item("raw_iron", 3, 0, 110), item("coal", 2, 1, 263), item("iron_ingot", 64, 2, 265)] as const,
      fuel: 0.5,
      progress: 0,
      step: { kind: "wait_output" as const, item: { name: "iron_ingot" }, count: 65, timeoutMs: 30_000 },
      expectedStopReason: "furnace_output_occupied",
      expectMatch: /output slot \(window:2\) is full \(iron_ingot x64\).*take_output/,
      forbidMatch: null as RegExp | null,
    },
    {
      name: "non-smeltable input for smoker aborts fast with furnace_not_smelting and no false window:2 blame",
      station: "smoker" as const,
      slots: [item("cobblestone", 3, 0, 4), item("coal", 2, 1, 263), null] as const,
      fuel: 0,
      progress: 0,
      step: { kind: "wait_output" as const, count: 1, timeoutMs: 30_000 },
      expectedStopReason: "furnace_not_smelting",
      expectMatch: /smoker made no smelting progress for 2500ms.*cobblestone may not be smeltable in smoker/,
      forbidMatch: /window:2.*blocks smelting/,
    },
  ];

  for (const row of stallCases) {
    await t.test(row.name, async (sub) => {
      sub.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      const { adapter, bot } = await setup({ blocks: [block(row.station, FURNACE)] }, { now: () => Date.now() });
      sub.after(() => adapter.shutdown());
      const open = bot.openFurnace.bind(bot);
      bot.openFurnace = async (target) => {
        const win = await open(target);
        win.slots[0] = row.slots[0];
        win.slots[1] = row.slots[1];
        win.slots[2] = row.slots[2];
        (win as unknown as { fuel: number | null; progress: number | null }).fuel = row.fuel;
        (win as unknown as { fuel: number | null; progress: number | null }).progress = row.progress;
        return win;
      };
      const startAt = Date.now();
      const action = adapter.actions.furnace({
        position: FURNACE,
        expectedBlock: row.station,
        steps: [row.step],
      });
      await nextTurn();
      sub.mock.timers.tick(2_500);
      const result = await action;
      assert.equal(result.stopReason, row.expectedStopReason, result.summary);
      assert.ok(result.returnedAt - startAt < 5_000, `expected fast fail <5s, got ${result.returnedAt - startAt}ms`);
      assert.match(result.summary, row.expectMatch, result.summary);
      if (row.forbidMatch !== null) {
        assert.doesNotMatch(result.summary, row.forbidMatch, result.summary);
      }
    });
  }

  await t.test("actively smelting furnace with empty fuel slot (burning fuel > 0, progress > 0) does not false-stall", async (sub) => {
    sub.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const { adapter, bot } = await setup({ blocks: [block("furnace", FURNACE)] }, { now: () => Date.now() });
    sub.after(() => adapter.shutdown());
    const open = bot.openFurnace.bind(bot);
    bot.openFurnace = async (target) => {
      const win = await open(target);
      win.slots[0] = item("raw_iron", 1, 0, 110);
      win.slots[1] = null;
      win.slots[2] = null;
      (win as unknown as { fuel: number | null; progress: number | null }).fuel = 0.6;
      (win as unknown as { fuel: number | null; progress: number | null }).progress = 0.35;
      return win;
    };
    const action = adapter.actions.furnace({
      position: FURNACE,
      steps: [{ kind: "wait_output", count: 1, timeoutMs: 20_000 }],
    });
    await nextTurn();
    sub.mock.timers.tick(8_000);
    await nextTurn();
    assert.ok(bot.currentWindow, "actively smelting furnace must stay open past stall detection window");
    bot.currentWindow.slots[0] = null;
    bot.currentWindow.slots[2] = item("iron_ingot", 1, 2, 265);
    sub.mock.timers.tick(20);
    const result = await action;
    assert.equal(result.status, "completed", result.summary);
  });

  await t.test("short timeout with compatible same-item stack in window:2 does not falsely claim a different item blocks smelting", async (sub) => {
    const { adapter, bot } = await setup({ blocks: [block("furnace", FURNACE)] });
    sub.after(() => adapter.shutdown());
    const open = bot.openFurnace.bind(bot);
    bot.openFurnace = async (target) => {
      const win = await open(target);
      win.slots[0] = item("raw_iron", 2, 0, 110);
      win.slots[1] = item("coal", 2, 1, 263);
      win.slots[2] = item("iron_ingot", 1, 2, 265);
      (win as unknown as { fuel: number | null; progress: number | null }).fuel = 0.5;
      (win as unknown as { fuel: number | null; progress: number | null }).progress = 0.2;
      return win;
    };
    const result = await adapter.actions.furnace({
      position: FURNACE,
      steps: [{ kind: "wait_output", item: { name: "iron_ingot" }, count: 2, timeoutMs: 25 }],
    });
    assert.equal(result.stopReason, "furnace_output_timeout", result.summary);
    assert.match(result.summary, /input: raw_iron x2, fuel: coal x2, output: iron_ingot x1, burn: 50%, progress: 20%/);
    assert.doesNotMatch(result.summary, /a different item in window:2 blocks smelting/);
  });
});

test("equipment slot diagnostics and armor cursor-recovery hint surface exact slot, item, and recovery action", async (t) => {
  await t.test("cursor_occupied suggests matching empty armor slot (player:6) when holding armor with full 9..44", async (sub) => {
    const { adapter, bot } = await setup({
      items: Array.from({ length: 36 }, (_, offset) => item("oak_planks", 64, 9 + offset, 100)),
    });
    sub.after(() => adapter.shutdown());
    bot.inventory.selectedItem = item("iron_chestplate", 1, -1, 307);

    const rejected = await adapter.actions.transfer({
      source: { namespace: "player", slot: 9 },
      destination: { namespace: "player", slot: 10 },
      count: 1,
    });
    assert.equal(rejected.status, "rejected", rejected.summary);
    assert.equal(rejected.stopReason, "cursor_occupied");
    assert.match(rejected.summary, /no empty player slots \(9\.\.44\)/);
    assert.match(rejected.summary, /matching torso armor slot \(player:6\) is empty/);
    assert.ok(
      rejected.summary.includes('window.click({ slot: { namespace: "player", slot: 6 }, button: 0, mode: 0 })'),
      rejected.summary
    );
  });

  await t.test("window.click and container item.transfer emit actionable unequip diagnostics for worn armor", async (sub) => {
    const { adapter, bot } = await setup({
      items: [item("iron_chestplate", 1, 6, 307)],
      blocks: [block("chest", CHEST)],
    });
    sub.after(() => adapter.shutdown());

    const preOpen = await adapter.actions.transfer({
      container: { position: CHEST, expectedBlock: "chest" },
      source: { namespace: "player", slot: 6 },
      destination: { namespace: "window", slot: 0 },
      count: 1,
    });
    assert.equal(preOpen.status, "rejected", preOpen.summary);
    assert.equal(preOpen.stopReason, "source_slot_unavailable");
    assert.match(preOpen.summary, /player slot 6 \(equipped torso, holds iron_chestplate\)/);
    assert.ok(preOpen.summary.includes('item.equip({ item: "empty", destination: "torso" })'), preOpen.summary);
    assert.match(preOpen.summary, /empty slots: 9, 10, 11/);

    await bot.openBlock(block("chest", CHEST));
    const clicked = await adapter.actions.windowClick({
      slot: { namespace: "player", slot: 6 },
      button: 0,
      mode: 0,
    });
    assert.equal(clicked.status, "rejected", clicked.summary);
    assert.equal(clicked.stopReason, "slot_unavailable");
    assert.match(clicked.summary, /player slot 6 \(equipped torso, holds iron_chestplate\)/);
    assert.ok(clicked.summary.includes('item.equip({ item: "empty", destination: "torso" })'), clicked.summary);
  });
});

test("furnace wait_output tracks craft_progress_bar packets across openFurnace so missing totalFuel/totalProgress never triggers false furnace_not_smelting", async (t) => {
  const cases = [
    {
      name: "buffers initial properties 0..3 sent before openFurnace resolves while window.fuel/progress stay 0",
      sendTotalsOnOpen: true,
      emitActiveTicks: true,
      expectedStatus: "completed" as const,
      expectedStopReason: null as string | null,
    },
    {
      name: "keeps smelting active on positive raw fuel/progress ticks even when totalFuel/totalProgress are absent",
      sendTotalsOnOpen: false,
      emitActiveTicks: true,
      expectedStatus: "completed" as const,
      expectedStopReason: null as string | null,
    },
    {
      name: "still fast-fails with furnace_not_smelting when craft_progress_bar reports 0 fuel and 0 progress",
      sendTotalsOnOpen: true,
      emitActiveTicks: false,
      expectedStatus: "partial" as const,
      expectedStopReason: "furnace_not_smelting" as string | null,
    },
  ];

  for (const tc of cases) {
    await t.test(tc.name, async (sub) => {
      sub.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      const { adapter, bot } = await setup({ blocks: [block("furnace", FURNACE)] }, { now: () => Date.now() });
      sub.after(() => adapter.shutdown());
      const client = new EventEmitter();
      (bot as unknown as { _client?: EventEmitter })._client = client;

      let activeWin: Awaited<ReturnType<typeof bot.openFurnace>> | null = null;
      const open = bot.openFurnace.bind(bot);
      bot.openFurnace = async (target) => {
        const win = await open(target);
        activeWin = win;
        win.slots[0] = item("raw_iron", 8, 0, 110);
        win.slots[1] = item("coal", 1, 1, 263);
        win.slots[2] = null;
        // Simulate Mineflayer's missed-totals bug: window.fuel and window.progress are stuck at 0.
        (win as unknown as { fuel: number | null; progress: number | null }).fuel = 0;
        (win as unknown as { fuel: number | null; progress: number | null }).progress = 0;
        if (tc.sendTotalsOnOpen) {
          client.emit("craft_progress_bar", { windowId: win.id, property: 1, value: 1600 });
          client.emit("craft_progress_bar", { windowId: win.id, property: 3, value: 200 });
        }
        client.emit("craft_progress_bar", { windowId: win.id, property: 0, value: tc.emitActiveTicks ? 1200 : 0 });
        client.emit("craft_progress_bar", { windowId: win.id, property: 2, value: tc.emitActiveTicks ? 40 : 0 });
        return win;
      };

      const action = adapter.actions.furnace({
        position: FURNACE,
        expectedBlock: "furnace",
        steps: [{ kind: "wait_output", item: { name: "iron_ingot" }, count: 1, timeoutMs: 15_000 }],
      });

      await nextTurn();
      // Advance past FURNACE_STALL_DETECT_MS (2500ms) while server emits raw tick progress.
      for (let step = 1; step <= 4; step += 1) {
        sub.mock.timers.tick(1_000);
        await nextTurn();
        if (activeWin !== null) {
          client.emit("craft_progress_bar", {
            windowId: activeWin.id,
            property: 0,
            value: tc.emitActiveTicks ? 1200 - step * 20 : 0,
          });
          client.emit("craft_progress_bar", {
            windowId: activeWin.id,
            property: 2,
            value: tc.emitActiveTicks ? 40 + step * 30 : 0,
          });
        }
      }
      if (tc.emitActiveTicks && activeWin !== null) {
        activeWin.slots[0] = item("raw_iron", 7, 0, 110);
        activeWin.slots[2] = item("iron_ingot", 1, 2, 265);
      }
      sub.mock.timers.tick(200);
      const outcome = await action;
      assert.equal(outcome.status, tc.expectedStatus, outcome.summary);
      assert.equal(outcome.stopReason, tc.expectedStopReason, outcome.summary);
      assert.equal(client.listenerCount("craft_progress_bar"), 0, "must dispose craft_progress_bar listener");
    });
  }
});

test("item.toss appends a Q-drop factual note for throwable projectiles while omitting it for ordinary items", async (t) => {
  const cases = [
    { label: "ender_eye gets Q-drop projectile note", itemName: "ender_eye", expectNote: true },
    { label: "ender_pearl gets Q-drop projectile note", itemName: "ender_pearl", expectNote: true },
    { label: "snowball gets Q-drop projectile note", itemName: "snowball", expectNote: true },
    { label: "negative: cobblestone omits projectile note", itemName: "cobblestone", expectNote: false },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async (sub) => {
      const transport = createActionTransport({
        items: [{ name: tc.itemName, count: 4, slot: 25 }],
      });
      const adapter = createActionAdapter(transport);
      await startActionAdapter(adapter, transport);
      sub.after(() => adapter.shutdown());

      const result = await adapter.actions.toss({
        slot: { namespace: "player", slot: 25 },
        count: 1,
        item: { name: tc.itemName },
      });
      assert.equal(result.status, "completed", result.summary);
      if (tc.expectNote) {
        assert.match(result.summary, /Q-drop.*does not launch a projectile/i, result.summary);
        assert.match(result.summary, new RegExp(`item\\.use\\(\\{ item: "${tc.itemName}", target: \\{ kind: "self" \\} \\}\\)`), result.summary);
      } else {
        assert.doesNotMatch(result.summary, /does not launch a projectile/i, result.summary);
      }
    });
  }
});
