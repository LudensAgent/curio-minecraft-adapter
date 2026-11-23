import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

test("world.inspect_box enforces zero-xray 3D DDA visibility, extracts key block properties, and validates bounds", async (t) => {
  const blocks = [
    // Visible floor + wheat crop with age=7 + farmland with moisture=7.
    block("farmland", { x: 2, y: 63, z: 0 }, { props: { moisture: 7, ignored_key: "x" } }),
    block("wheat", { x: 2, y: 64, z: 0 }, { boundingBox: "empty", props: { age: 7 } }),
    block("air", { x: 2, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
    // Visible solid stone wall at x=3 blocking x=4.
    block("stone", { x: 3, y: 63, z: 0 }),
    block("stone", { x: 3, y: 64, z: 0 }),
    block("stone", { x: 3, y: 65, z: 0 }),
    // Hidden diamond_ore strictly behind the opaque wall + surrounded by stone (zero x-ray!).
    block("stone", { x: 4, y: 63, z: 0 }),
    block("diamond_ore", { x: 4, y: 64, z: 0 }),
    block("stone", { x: 4, y: 65, z: 0 }),
    block("stone", { x: 5, y: 64, z: 0 }),
    block("stone", { x: 4, y: 64, z: -1 }),
    block("stone", { x: 4, y: 64, z: 1 }),
    // Clear sight corridor from eye (0.5, 65.62, 0.5) to x=2..3.
    block("air", { x: 0, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 1, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 2, y: 66, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 3, y: 66, z: 0 }, { boundingBox: "empty", diggable: false }),
  ];

  const transport = createActionTransport({ blocks });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);
  const capabilities = createMinecraftCapabilities({ body: adapter });

  await t.test("returns visible blocks with filtered properties and marks hidden ore as occluded", () => {
    const result = capabilities.inspectBox({
      min: { x: 2, y: 63, z: 0 },
      max: { x: 4, y: 65, z: 0 },
    });
    assert.equal(result.status, "completed");
    assert.equal(result.counts.total, 9);
    const byPos = new Map(
      result.cells.map((c) => [`${c.position.x},${c.position.y},${c.position.z}`, c])
    );
    const wheat = byPos.get("2,64,0")!;
    assert.equal(wheat.status, "observed");
    assert.equal(wheat.block, "wheat");
    assert.equal(wheat.empty, false);
    assert.deepEqual(wheat.properties, { age: 7 });

    const farmland = byPos.get("2,63,0")!;
    assert.equal(farmland.status, "observed");
    assert.equal(farmland.block, "farmland");
    assert.deepEqual(farmland.properties, { moisture: 7 });

    const airCell = byPos.get("2,65,0")!;
    assert.equal(airCell.status, "observed");
    assert.equal(airCell.block, "air");
    assert.equal(airCell.empty, true);

    const hiddenOre = byPos.get("4,64,0")!;
    assert.equal(hiddenOre.status, "occluded");
    assert.equal(hiddenOre.block, undefined, "occluded cell must NEVER leak diamond_ore");
    assert.equal(hiddenOre.properties, undefined);
  });

  await t.test("rejects oversized volume and blocks out-of-range boxes", () => {
    const oversized = capabilities.inspectBox({
      min: { x: 0, y: 60, z: 0 },
      max: { x: 5, y: 65, z: 5 },
    });
    assert.equal(oversized.status, "rejected");
    assert.equal(oversized.stopReason, "invalid_input");

    const farAway = capabilities.inspectBox({
      min: { x: 30, y: 64, z: 0 },
      max: { x: 31, y: 65, z: 1 },
    });
    assert.equal(farAway.status, "blocked");
    assert.equal(farAway.stopReason, "out_of_range");
  });

  await adapter.shutdown();
});

test("block.place_torch auto-selects a visible non-ceiling support when support/face are omitted", async () => {
  const blocks = [
    block("stone", { x: 0, y: 63, z: 0 }),
    block("stone", { x: 1, y: 63, z: 0 }),
    block("stone", { x: 2, y: 63, z: 0 }),
    block("air", { x: 0, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 1, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 2, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 2, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
  ];
  const transport = createActionTransport({
    blocks,
    items: [{ name: "torch", count: 4, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);
  const capabilities = createMinecraftCapabilities({ body: adapter });

  const partialInput = await capabilities.placeTorch({
    position: { x: 2, y: 64, z: 0 },
    support: { x: 2, y: 63, z: 0 },
    authorization: { edit: true },
  });
  assert.equal(partialInput.status, "rejected");
  assert.equal(partialInput.stopReason, "invalid_input");

  const placed = await capabilities.placeTorch({
    position: { x: 2, y: 64, z: 0 },
    authorization: { edit: true },
    inventorySlot: 36,
  });
  assert.equal(placed.status, "completed");
  assert.equal(placed.placed, true);

  await adapter.shutdown();
});
