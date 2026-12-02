import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createMinecraftAdapterModule, type MinecraftAdapterHost } from "../src/module.ts";
import { block, createActionTransport } from "./fixtures/action-owner.ts";
import { moduleHostInput } from "./fixtures/module-catalog.ts";
import { createSpatialHarness } from "./fixtures/spatial-fixtures.ts";

const visit = (x: number, y: number, z: number, visitedAt: number, dimension = "the_nether") => ({
  dimension, position: { x, y, z }, visitedAt, stale: false, fromPriorSession: false,
});

test("spatial memory reads integer visited cells in latest-visit order by dimension", async (t) => {
  const footprints = [
    visit(2.9, 67.4, 1.3, 20, " Minecraft:The_Nether "),
    visit(0, 67, 1, 10),
    visit(2, 67, 1, 1),
    visit(-0.2, 67.9, -2.5, 10),
    visit(7, 68, 0, 22, "other:the_nether"),
    visit(9, 68, 0, 23, "overworld"),
  ];
  const overrides = { sessionId: "visited-cells-by-dimension", readFootprints: () => footprints };
  const { memory, dispose } = await createSpatialHarness(overrides);
  t.after(dispose);
  assert.deepEqual(memory.readVisitedSpatialCells("the_nether"), [], "before initialization");
  await memory.initialize();
  const nether = [[-1, 67, -3], [0, 67, 1], [2, 67, 1]];
  const cases = [
    ["the_nether", nether],
    [" Minecraft:THE_NETHER ", nether],
    ["overworld", [[9, 68, 0]]],
    ["other:the_nether", []],
    ["minecraft:other:the_nether", []],
    ["minecraft:", []],
    [" ", []],
    [undefined, []],
  ] as const;
  for (const [spaceId, expected] of cases) {
    assert.deepEqual(memory.readVisitedSpatialCells(spaceId), expected, String(spaceId));
  }
  await memory.close();
  assert.deepEqual(memory.readVisitedSpatialCells("the_nether"), [], "after close");
});

test("the visited cell limit applies after retaining the most recent visit to each cell", async (t) => {
  const footprints = Array.from({ length: 4098 }, (_, x) => visit(x, 67, 0, x));
  footprints.push(visit(0.5, 67, 0, 4098));
  const overrides = { sessionId: "visited-cell-limit", readFootprints: () => footprints };
  const { memory, dispose } = await createSpatialHarness(overrides);
  t.after(dispose);
  await memory.initialize();
  const cells = memory.readVisitedSpatialCells("the_nether");
  assert.equal(cells.length, 4096);
  assert.deepEqual(cells[0], [3, 67, 0]);
  assert.deepEqual(cells.slice(-2), [[4097, 67, 0], [0, 67, 0]]);
});

test("the adapter host exposes remembered visits only while spatial memory is ready", async (t) => {
  for (const enabled of [true, false]) {
    await t.test(enabled ? "spatial memory enabled" : "spatial memory disabled", async (t) => {
      const directory = await mkdtemp(join(tmpdir(), "ludens-visited-cells-"));
      const transport = createActionTransport({
        dimension: "the_nether",
        position: { x: -2.5, y: 67, z: 1.5 },
        blocks: [block("nether_bricks", { x: -3, y: 66, z: 1 })],
      });
      const module = createMinecraftAdapterModule({ createBot: transport.createBot, spatial: enabled });
      const host = (await module.createHost(await moduleHostInput(directory, transport))) as MinecraftAdapterHost;
      t.after(async () => {
        await host.shutdown();
        await rm(directory, { recursive: true, force: true });
      });
      assert.deepEqual(host.readVisitedSpatialCells("the_nether"), [], "before initialization");
      const lease = host.openLease({ portId: "port", scopeId: "scope" });
      const initialized = lease.gameAdapterPort.initialize?.();
      transport.bots[0]!.emit("spawn");
      await initialized;
      const expected = enabled ? [[-3, 67, 1]] : [];
      for (const spaceId of ["the_nether", "minecraft:the_nether"]) {
        assert.deepEqual(host.readVisitedSpatialCells(spaceId), expected, spaceId);
      }
      assert.deepEqual(host.readVisitedSpatialCells("other:the_nether"), []);
      assert.deepEqual(host.readVisitedSpatialCells(), []);
    });
  }
});
