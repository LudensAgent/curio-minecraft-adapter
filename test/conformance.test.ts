/**
 * F6-T3: the Minecraft adapter must pass the game-agnostic conformance suite
 * over the controlled transport. No real server is used.
 */

import assert from "node:assert/strict";
import {
  cp,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  formatAdapterConformanceReport,
  runAdapterConformance,
  type AdapterConformanceHarness,
  type ConformanceOperationCase,
} from "@ludensagent/composition/conformance";
import type { MinecraftBot } from "../src/index.ts";
import { createMinecraftAdapterModule } from "../src/module.ts";
import { block, createActionTransport } from "./fixtures/action-owner.ts";
import {
  MODULE_CONNECTION,
  MODULE_IDENTITIES,
  MODULE_IMPLEMENTATIONS,
  MODULE_WORLD,
} from "./fixtures/module-catalog.ts";

const BINDING = { portId: "conformance-port", scopeId: "conformance-world" };

/**
 * Writes that carry gameplay. Handshake and keep-alive packets are excluded,
 * matching the C10 counter contract.
 */
const GAMEPLAY_WRITES = new Set([
  "position",
  "look",
  "position_look",
  "flying",
  "block_dig",
  "block_place",
  "use_item",
  "use_entity",
  "arm_animation",
  "entity_action",
  "held_item_slot",
  "steer_vehicle",
  "player_input",
  "window_click",
  "close_window",
  "set_creative_slot",
  "name_item",
  "enchant_item",
  "select_trade",
]);

test("the Minecraft adapter passes the conformance suite", async () => {
  const directory = await mkdtemp(join(tmpdir(), "minecraft-conformance-"));
  const transport = createActionTransport({
    blocks: [
      block("stone", { x: 2, y: 64, z: 0 }),
      block("stone", { x: 4, y: 64, z: 0 }),
      block("stone", { x: 6, y: 64, z: 0 }),
    ],
  });
  let seenWrites = 0;
  const countWrites = (): number => {
    const bot = transport.bots[0];
    if (bot === undefined) return 0;
    const total = bot._client.writes.filter((write) =>
      GAMEPLAY_WRITES.has(write.name)
    ).length;
    const delta = total - seenWrites;
    seenWrites = total;
    return delta;
  };
  const operations: readonly ConformanceOperationCase[] = [
    {
      name: "mine-completed",
      bindingKey: MODULE_IDENTITIES.dig.bindingKey,
      inputs: { position: { x: 2, y: 64, z: 0 } },
      expectedStatus: "completed",
    },
    {
      name: "step-rejected",
      bindingKey: MODULE_IDENTITIES.step.bindingKey,
      inputs: { direction: "sideways", distance: 1 },
      expectedStatus: "rejected",
      expectedErrorCode: "invalid_input",
    },
    {
      name: "mine-failed",
      bindingKey: MODULE_IDENTITIES.dig.bindingKey,
      inputs: { position: { x: 4, y: 64, z: 0 } },
      expectedStatus: "failed",
      prepare() {
        const bot = transport.bots[0];
        if (bot !== undefined) bot.digThrows = true;
      },
    },
    {
      name: "mine-unknown",
      bindingKey: MODULE_IDENTITIES.dig.bindingKey,
      inputs: { position: { x: 4, y: 64, z: 0 } },
      expectedStatus: "unknown",
      prepare() {
        const bot = transport.bots[0];
        if (bot !== undefined) {
          bot.digThrows = false;
          bot.digChangesBlock = false;
        }
      },
    },
    {
      name: "mine-aborted-before-dispatch",
      bindingKey: MODULE_IDENTITIES.dig.bindingKey,
      inputs: { position: { x: 2, y: 64, z: 0 } },
      expectedStatus: "unknown",
      expectedErrorCode: "aborted_before_dispatch",
      abort: "before",
    },
    {
      name: "mine-cancelled-after-start",
      bindingKey: MODULE_IDENTITIES.dig.bindingKey,
      inputs: { position: { x: 4, y: 64, z: 0 } },
      expectedStatus: "cancelled",
      abort: "after_start",
      abortAfterMs: 80,
      prepare() {
        const bot = transport.bots[0];
        if (bot !== undefined) {
          bot.hangDig = true;
        }
      },
    },
  ];
  // The loader hashes the package entry, which is not committed to dist/.
  // Stage the tracked source entry and assets so `npm test` is independent of
  // a prior `npm run build`. This validates the module contract, not the
  // packaged artifact: `npm run build` requires dist/module.js and
  // package-exports.test.ts pins the export map.
  const packageRoot = await mkdtemp(
    join(tmpdir(), "minecraft-conformance-pkg-")
  );
  await cp(
    fileURLToPath(new URL("../assets/", import.meta.url)),
    join(packageRoot, "assets"),
    { recursive: true }
  );
  await mkdir(join(packageRoot, "src"), { recursive: true });
  await cp(
    fileURLToPath(new URL("../src/index.ts", import.meta.url)),
    join(packageRoot, "src", "index.ts")
  );
  await writeFile(
    join(packageRoot, "package.json"),
    `${JSON.stringify(
      {
        name: "@ludensagent/minecraft-adapter",
        version: "0.1.0",
        type: "module",
        exports: { ".": "./src/index.ts" },
      },
      null,
      2
    )}\n`
  );
  const module = {
    ...createMinecraftAdapterModule({
      createBot(options) {
        const bot: MinecraftBot = transport.createBot(options);
        setImmediate(() => {
          (
            bot as unknown as { emit(event: string, ...args: unknown[]): void }
          ).emit("spawn");
        });
        return bot;
      },
      spatial: false,
      initializeTimeoutMs: 5_000,
      effectLimits: [{ effectKey: "block:edit", amount: 8 }],
    }),
    packageRoot: new URL("assets/", pathToFileURL(`${packageRoot}/`)),
  };
  const harness: AdapterConformanceHarness = {
    module,
    binding: BINDING,
    dataDir: directory,
    worldIdentity: MODULE_WORLD,
    connection: MODULE_CONNECTION,
    implementations: MODULE_IMPLEMENTATIONS,
    operations,
    events: [
      {
        name: "player-death",
        raw: {
          sourceId: "minecraft-mineflayer",
          sourceEpoch: "1",
          sourceEventId: "event-1",
          sequence: 1,
          receivedAt: 1_700_000_000_001,
          facts: { type: "player.death" },
        },
        prepare() {
          const bot = transport.bots[0];
          if (bot !== undefined) bot.health = 10;
        },
      },
      {
        name: "connection-ended",
        raw: {
          sourceId: "minecraft-mineflayer",
          sourceEpoch: "1",
          sourceEventId: "event-2",
          sequence: 2,
          receivedAt: 1_700_000_000_002,
          facts: { type: "connection.ended", reason: null },
        },
      },
    ],
    eventFields: { "player.death": [] },
    transportWrites: countWrites,
  };
  try {
    const report = await runAdapterConformance(harness);
    const formatted = formatAdapterConformanceReport(report);
    assert.equal(report.passed, true, formatted);
    for (const entry of report.checks) {
      assert.notEqual(entry.status, "fail", `${entry.id}: ${formatted}`);
    }
    // C4 cannot be verified until a base skill reports progress.
    assert.equal(
      report.checks.find((entry) => entry.id === "C4")?.status,
      "skip",
      formatted
    );
    for (const id of [
      "C1",
      "C2",
      "C3",
      "C5",
      "C6",
      "C7",
      "C8",
      "C9",
      "C10",
      "C11",
    ]) {
      assert.equal(
        report.checks.find((entry) => entry.id === id)?.status,
        "pass",
        `${id}: ${formatted}`
      );
    }
    assert.equal(report.complete, false, formatted);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(packageRoot, { recursive: true, force: true });
  }
});
