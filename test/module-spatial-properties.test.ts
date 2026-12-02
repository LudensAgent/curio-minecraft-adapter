import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createMinecraftAdapterModule } from "../src/module.ts";
import { block, createActionTransport } from "./fixtures/action-owner.ts";
import { moduleHostInput } from "./fixtures/module-catalog.ts";

test("live region observations expose frozen crop state and omit properties for air and plain blocks", async (t) => {
  const eye = { x: 0, y: 65, z: 0 };
  const air = { x: 1, y: 65, z: -1 };
  const wheat = { x: 1, y: 65, z: 0 };
  const stone = { x: 1, y: 65, z: 1 };
  const transport = createActionTransport({
    blocks: [
      block("air", eye),
      block("air", air, { props: { synthetic: true } }),
      block("wheat", wheat, { props: { age: 7 } }),
      block("stone", stone),
    ],
  });
  const module = createMinecraftAdapterModule({
    createBot: (options) => {
      const bot = transport.createBot(options);
      const spawned = transport.bots.at(-1)!;
      queueMicrotask(() => spawned.emit("spawn"));
      return bot;
    },
    spatial: false,
  });
  const directory = await mkdtemp(join(tmpdir(), "module-spatial-properties-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const host = await module.createHost(await moduleHostInput(directory, transport));
  t.after(() => host.shutdown());
  const lease = host.openLease({ portId: "port", scopeId: "scope" });
  await lease.gameAdapterPort.initialize?.();

  assert.ok(host.observeSpatialRegion);
  const observed = await host.observeSpatialRegion({ min: air, max: stone });
  const crop = observed[1]!;
  assert.ok(Object.isFrozen(crop));
  assert.ok(crop.properties && Object.isFrozen(crop.properties));
  assert.deepEqual(observed, [
    { ...air, status: "observed", actual: "empty", empty: true },
    { ...wheat, status: "observed", actual: "wheat", empty: false, properties: { age: 7 } },
    { ...stone, status: "observed", actual: "stone", empty: false },
  ]);

  const bot = transport.bots[0]!;
  bot.setBlock(block("wheat", wheat, { props: { age: "7" } }));
  delete bot.getBlock(stone)!.getProperties;
  assert.deepEqual(await host.observeSpatialRegion({ min: wheat, max: stone }), [
    { ...wheat, status: "observed", actual: "wheat", empty: false, properties: { age: "7" } },
    { ...stone, status: "observed", actual: "stone", empty: false },
  ]);
});
