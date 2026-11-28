import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import test from "node:test";

import { createMinecraftAdapterModule } from "../src/module.ts";
import type { MinecraftActionResult } from "../src/actions/types.ts";
import { readSpatialVisionCell, type MinecraftSpatialMemory } from "../src/spatial/memory.ts";
import { block, createActionTransport } from "./fixtures/action-owner.ts";
import { MODULE_IMPLEMENTATIONS, moduleHostInput } from "./fixtures/module-catalog.ts";
import { blockStateObservation } from "./fixtures/navigation-fixtures.ts";
import { snapshotOf } from "./fixtures/spatial-fixtures.ts";

test("base interaction settles its spatial receipt before the next base operation", async (t) => {
  for (const rejects of [false, true]) {
    await t.test(rejects ? "ingest rejection preserves the outcome" : "travel sees the opened doorway", async (t) => {
      const directory = await mkdtemp(join(tmpdir(), "module-sequence-"));
      const start = { x: 0.5, y: 65, z: 0.5 };
      const lower = { x: 0, y: 65, z: -1 };
      const upper = { x: 0, y: 66, z: -1 };
      const door = (position: typeof lower, half: string, open: boolean) =>
        block("oak_door", position, {
          props: { facing: "south", hinge: "left", half, open, powered: false },
        });
      const blocks = [];
      for (const x of [-2, -1, 0, 1, 2]) {
        for (let z = -4; z <= 2; z++) {
          for (let y = 62; y <= 69; y++) {
            const position = { x, y, z };
            blocks.push(x === 0 && z === -1 && (y === lower.y || y === upper.y)
              ? door(position, y === lower.y ? "lower" : "upper", false)
              : block(y <= 64 || (x !== 0 && y <= 67) ? "stone" : "air", position));
          }
        }
      }
      const transport = createActionTransport({ position: start, blocks });
      const module = createMinecraftAdapterModule({
        createBot: transport.createBot,
        spatialCheckpointIntervalMs: 0,
      });
      const input = await moduleHostInput(directory, transport);
      const host = await module.createHost({ ...input, clock: Date.now });
      const lease = host.openLease({ portId: "port", scopeId: "scope" });
      t.after(async () => {
        await host.shutdown();
        await rm(directory, { recursive: true, force: true });
      });

      const initialized = lease.gameAdapterPort.initialize?.();
      const bot = transport.bots[0];
      assert.ok(bot);
      const activateBlock = bot.activateBlock.bind(bot);
      t.mock.method(bot, "activateBlock", async (target: Parameters<typeof activateBlock>[0]) => {
        await activateBlock(target);
        bot.setBlock(door(upper, "upper", true));
      });
      bot.moveSpeed = 0.2;
      bot.emit("spawn");
      await initialized;

      const spatial = host.spatialFacts as MinecraftSpatialMemory | undefined;
      assert.ok(spatial);
      const doorOpen = () => {
        const evidence = readSpatialVisionCell(spatial, "overworld", lower);
        return evidence.observed ? evidence.state.properties.open : undefined;
      };
      const spatialIdentity = spatial.readDiagnostics();
      const observedAt = Date.now() - 1;
      const seeded = await spatial.ingestSnapshot(snapshotOf(
        blocks.map(({ position, name, props }) =>
          blockStateObservation(position, name, Object.fromEntries(
            Object.entries(props).map(([key, value]) => [key, String(value)])
          ), { observedAt })
        ), {
          worldIdentity: spatialIdentity.adapterWorldIdentity,
          sourceEpoch: spatialIdentity.sourceEpoch,
          capturedAt: observedAt,
        }
      ));
      assert.ok(seeded.ok, JSON.stringify(seeded));
      assert.equal(doorOpen(), "false");

      let markIngestStarted!: (receipt: MinecraftActionResult) => void;
      const ingestStarted = new Promise<MinecraftActionResult>((resolve) => {
        markIngestStarted = resolve;
      });
      let releaseIngest!: () => void;
      const ingestGate = new Promise<void>((resolve) => {
        releaseIngest = resolve;
      });
      const ingestActionResult = spatial.ingestActionResult.bind(spatial);
      t.mock.method(spatial, "ingestActionResult", async (...args: Parameters<typeof ingestActionResult>) => {
        markIngestStarted(args[0]);
        await ingestGate;
        if (rejects) throw new Error("controlled spatial ingestion failure");
        return ingestActionResult(...args);
      });

      const interactIdentity = MODULE_IMPLEMENTATIONS.find(
        ({ identity }) => identity.bindingKey === "minecraft-mineflayer/base/interact"
      )?.identity;
      const travelIdentity = MODULE_IMPLEMENTATIONS.find(
        ({ identity }) => identity.bindingKey === "minecraft-mineflayer/base/travel_to"
      )?.identity;
      assert.ok(interactIdentity);
      assert.ok(travelIdentity);
      const interact = await lease.skillAdapterPort.getBaseImplementation(interactIdentity);
      const travel = await lease.skillAdapterPort.getBaseImplementation(travelIdentity);
      assert.ok(interact);
      assert.ok(travel);

      const invoked = interact.invoke({
        operationId: "open-door",
        implementation: interactIdentity,
        inputs: { target: { kind: "block", position: lower }, emptyHand: true },
        reservedEffects: [],
      });
      const sequence = invoked.then(async (interaction) => {
        const openAfterInteraction = doorOpen();
        const movement = rejects ? undefined : await travel.invoke({
          operationId: "walk-through-door",
          implementation: travelIdentity,
          inputs: {
            target: { kind: "cell", position: { x: 0, y: 65, z: -2 } },
            arrival: { kind: "exact" },
            allowedModes: ["walk"],
          },
          reservedEffects: [],
        });
        return { interaction, openAfterInteraction, movement };
      });
      const receipt = await Promise.race([ingestStarted, invoked.then(() => undefined)]);
      const settledBeforeIngest = await Promise.race([invoked.then(() => true), setTimeout(100, false)]);
      releaseIngest();

      const { interaction, openAfterInteraction, movement } = await sequence;
      assert.equal(settledBeforeIngest, false, "interaction resolved while its receipt was pending");
      assert.equal(interaction.status, "completed");
      const readback = receipt?.observedEffects
        .filter((effect) => effect.kind === "block.identity" && effect.target === "0,65,-1")
        .at(-1);
      assert.deepEqual(readback?.observed, {
        name: "oak_door",
        stateId: 1,
        properties: { facing: "south", hinge: "left", half: "lower", open: true, powered: false },
      });
      assert.equal(openAfterInteraction, rejects ? "false" : "true");
      if (!rejects) assert.equal(movement?.status, "completed", JSON.stringify(movement));
    });
  }
});
