import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createCapabilityBody, type CapabilityBody } from "./fixtures/capability-body.ts";

function makeFallingShaftBody(options: {
  readonly startY: number;
  readonly blocks: Record<string, string>;
  readonly defaultBlock?: (x: number, y: number, z: number) => string;
  readonly heldItem?: { readonly slot: number; readonly name: string; readonly count?: number } | null;
  readonly slots?: ReadonlyArray<{ readonly slot: number; readonly name: string; readonly count: number }>;
  readonly onMine?: (pos: { x: number; y: number; z: number }) => void;
}) {
  const world = new Map<string, string>(Object.entries(options.blocks));
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  const blockAt = (x: number, y: number, z: number): string => {
    const k = key(x, y, z);
    if (world.has(k)) return world.get(k)!;
    return options.defaultBlock ? options.defaultBlock(x, y, z) : "air";
  };

  let body: CapabilityBody;
  let currentY = options.startY;
  const applyGravity = (state: { position: { x: number; y: number; z: number } }) => {
    const px = Math.floor(state.position.x);
    const pz = Math.floor(state.position.z);
    let py = Math.floor(state.position.y + 0.15);
    while (py > -64) {
      const below = blockAt(px, py - 1, pz);
      if (below !== "air" && below !== "cave_air" && below !== "water" && below !== "lava") break;
      py -= 1;
      if (below === "water" || below === "lava") break;
    }
    currentY = py;
    body.setPosition({ x: state.position.x, y: py, z: state.position.z });
  };

  body = createCapabilityBody({
    position: { x: 0.5, y: options.startY, z: 0.5 },
    slots: options.slots ?? (options.heldItem ? [{ slot: options.heldItem.slot, name: options.heldItem.name, count: options.heldItem.count ?? 1 }] : []),
    heldItem: options.heldItem ? { name: options.heldItem.name, count: options.heldItem.count ?? 1 } : null,
    blockAt,
    mine: (position, state) => {
      options.onMine?.(position);
      world.set(key(position.x, position.y, position.z), "air");
      body.setBlock(position, "air");
      applyGravity(state);
      return "completed";
    },
  });
  return { body, world, getY: () => currentY };
}

test("block.excavate shaft_down descends vertical tree trunks and canopies safely while enforcing zero-x-ray, drop, fluid, stopBlock, tool, and autonomy guards", async (t) => {
  await t.test("descends a tall spruce trunk with direction omitted and stops cleanly on podzol ground via stopOnBlocks", async () => {
    const blocks: Record<string, string> = {
      "0,77,0": "spruce_log",
      "0,76,0": "spruce_log",
      "0,75,0": "spruce_log",
      "0,74,0": "spruce_log",
      "0,73,0": "podzol",
    };
    const { body, getY } = makeFallingShaftBody({
      startY: 78,
      blocks,
      heldItem: { slot: 36, name: "stone_axe" },
    });
    const service = createMinecraftCapabilities({ body, worldGeneration: "gen-1" });
    const result = await service.excavate({
      mode: "shaft_down",
      length: 10,
      authorization: { edit: true, maxActions: 16 },
      tool: { item: "stone_axe" },
      stopOnBlocks: ["podzol", "dirt", "grass_block"],
    });

    assert.equal(result.direction, null);
    assert.equal(result.mode, "shaft_down");
    assert.equal(result.status, "partial");
    assert.equal(result.stopReason, "observed_stop_block");
    assert.equal(result.cells.length, 4);
    assert.equal(result.stepsCompleted, 4);
    assert.equal(getY(), 74);
    assert.equal(result.lastBlock, "podzol");
  });

  await t.test("descends through transparent canopy leaves across safe 1-2 block air gaps and counts actual layers", async () => {
    const blocks: Record<string, string> = {
      "0,78,0": "spruce_leaves",
      "0,77,0": "air",
      "0,76,0": "spruce_leaves",
      "0,75,0": "spruce_leaves",
      "0,74,0": "grass_block",
    };
    const { body, getY } = makeFallingShaftBody({
      startY: 79,
      blocks,
      heldItem: null,
    });
    const service = createMinecraftCapabilities({ body, worldGeneration: "gen-1" });
    const result = await service.excavate({
      mode: "shaft_down",
      length: 4,
      authorization: { edit: true },
      tool: { item: "empty" },
    });

    assert.equal(result.status, "completed");
    assert.equal(result.stopReason, null);
    assert.equal(result.cells.length, 3);
    assert.equal(result.stepsCompleted, 4);
    assert.equal(getY(), 75);
  });

  await t.test("transparent canopy leaves stop BEFORE mining when >=4-block drop or lava is visibly below (zero x-ray)", async (sub) => {
    const cases = [
      {
        label: ">=4-block open drop beneath spruce_leaves stops with unsafe_drop_below and 0 mined blocks",
        blocks: {
          "0,78,0": "spruce_leaves",
          "0,77,0": "air",
          "0,76,0": "air",
          "0,75,0": "air",
          "0,74,0": "grass_block",
        },
        expectedStopReason: "unsafe_drop_below",
      },
      {
        label: "lava visible directly beneath spruce_leaves stops with exposed_fluid and 0 mined blocks",
        blocks: {
          "0,78,0": "spruce_leaves",
          "0,77,0": "air",
          "0,76,0": "lava",
        },
        expectedStopReason: "exposed_fluid",
      },
    ] as const;

    for (const tc of cases) {
      await sub.test(tc.label, async () => {
        let mined = 0;
        const { body } = makeFallingShaftBody({
          startY: 79,
          blocks: tc.blocks,
          onMine: () => { mined += 1; },
        });
        const service = createMinecraftCapabilities({ body, worldGeneration: "gen-1" });
        const result = await service.excavate({
          mode: "shaft_down",
          length: 6,
          authorization: { edit: true },
        });

        assert.equal(mined, 0, `[${tc.label}] must not mine transparent canopy over hazard`);
        assert.equal(result.status, "blocked");
        assert.equal(result.stopReason, tc.expectedStopReason);
        assert.equal(result.cells.length, 0);
      });
    }
  });

  await t.test("opaque blocks obey zero-x-ray: never peek beforehand, stop immediately when mining uncovers fluid or >3-block cavern drop", async (sub) => {
    const cases = [
      {
        label: "opaque stone over side lava mines stone first (zero x-ray) and stops with exposed_fluid",
        blocks: {
          "0,63,0": "stone",
          "1,63,0": "lava",
          "0,62,0": "stone",
        },
        expectedStopReason: "exposed_fluid",
        expectedMined: 1,
      },
      {
        label: "opaque stone over 5-block cavern drop stops immediately after uncovering the drop",
        blocks: {
          "0,63,0": "stone",
          "0,62,0": "air",
          "0,61,0": "air",
          "0,60,0": "air",
          "0,59,0": "air",
          "0,58,0": "stone",
        },
        expectedStopReason: "unsafe_drop_below",
        expectedMined: 1,
      },
    ] as const;

    for (const tc of cases) {
      await sub.test(tc.label, async () => {
        const { body } = makeFallingShaftBody({
          startY: 64,
          blocks: tc.blocks,
          heldItem: { slot: 36, name: "stone_pickaxe" },
        });
        const service = createMinecraftCapabilities({ body, worldGeneration: "gen-1" });
        const result = await service.excavate({
          mode: "shaft_down",
          length: 5,
          authorization: { edit: true },
          tool: { item: "stone_pickaxe" },
        });

        assert.equal(result.status, "partial");
        assert.equal(result.stopReason, tc.expectedStopReason);
        assert.equal(result.cells.length, tc.expectedMined);
      });
    }
  });

  await t.test("enforces edit authorization, harvest-tier autonomy, and AbortSignal cancellation", async (sub) => {
    await sub.test("rejects authorization.edit !== true with 0 actions", async () => {
      const { body } = makeFallingShaftBody({
        startY: 78,
        blocks: { "0,77,0": "spruce_log", "0,76,0": "podzol" },
      });
      const service = createMinecraftCapabilities({ body, worldGeneration: "gen-1" });
      const result = await service.excavate({
        mode: "shaft_down",
        length: 2,
        authorization: { edit: false as unknown as true },
      });
      assert.equal(result.status, "rejected");
      assert.equal(result.stopReason, "edit_authorization_required");
      assert.equal(result.cells.length, 0);
    });

    await sub.test("bare-handed shaft_down on stone stops with tool_required_for_harvest instead of auto-equipping", async () => {
      const { body } = makeFallingShaftBody({
        startY: 64,
        blocks: { "0,63,0": "stone", "0,62,0": "stone" },
        slots: [{ slot: 37, name: "stone_pickaxe", count: 1 }],
        heldItem: null,
      });
      const service = createMinecraftCapabilities({ body, worldGeneration: "gen-1" });
      const result = await service.excavate({
        mode: "shaft_down",
        length: 2,
        authorization: { edit: true },
        tool: { item: "empty" },
      });
      assert.equal(result.status, "blocked");
      assert.equal(result.stopReason, "tool_required_for_harvest");
      assert.equal(result.cells.length, 0);
    });

    await sub.test("pre-aborted AbortSignal cancels cleanly with 0 blocks mined", async () => {
      const controller = new AbortController();
      controller.abort("cancelled_by_caller");
      const { body } = makeFallingShaftBody({
        startY: 78,
        blocks: { "0,77,0": "spruce_log", "0,76,0": "podzol" },
      });
      const service = createMinecraftCapabilities({ body, worldGeneration: "gen-1" });
      const result = await service.excavate({
        mode: "shaft_down",
        length: 2,
        authorization: { edit: true },
        signal: controller.signal,
      });
      assert.equal(result.status, "cancelled");
      assert.equal(result.stopReason, "aborted");
      assert.equal(result.cells.length, 0);
    });
  });

  await t.test("Base template accepts shaft_down without direction, rejects stairs_down without direction, and move.descend reports shaft_down factually", async () => {
    const { body, getY } = makeFallingShaftBody({
      startY: 76,
      blocks: { "0,75,0": "spruce_log", "0,74,0": "spruce_log", "0,73,0": "podzol" },
      heldItem: { slot: 36, name: "stone_axe" },
    });
    const service = createMinecraftCapabilities({ body, worldGeneration: "gen-1" });
    const templates = createMinecraftBaseTemplates({
      actions: {} as never,
      capabilities: () => service,
      environment: () => ({
        worldIdentity: "ludens:world",
        worldGeneration: "gen-1",
        dimension: "overworld",
        sourceEpoch: 3,
        environmentRevision: "env-3",
        ownerId: "owner-1",
      }),
    });
    const excavateTemplate = templates.find(
      (item) => item.bindingKey === "minecraft-mineflayer/base/excavate"
    );
    assert.ok(excavateTemplate !== undefined);

    assert.deepEqual(
      excavateTemplate.validateInputs?.({
        mode: "shaft_down",
        length: 2,
        authorization: { edit: true },
        tool: { item: "stone_axe" },
      }),
      { ok: true }
    );
    const outcome = (await excavateTemplate.invoke({
      operationId: "op-shaft-down-1",
      inputs: {
        mode: "shaft_down",
        length: 2,
        authorization: { edit: true },
        tool: { item: "stone_axe" },
      },
      reservedEffects: [],
    })) as { output: Record<string, unknown>; receipt: { status: string } };
    assert.equal(outcome.receipt.status, "completed");
    assert.equal(outcome.output.status, "completed");
    assert.equal(outcome.output.stepsCompleted, 2);
    assert.equal(outcome.output.cellsMined, 2);
    assert.equal(getY(), 74);

    assert.equal(
      excavateTemplate.validateInputs?.({
        mode: "stairs_down",
        length: 2,
        authorization: { edit: true },
      }).ok,
      false
    );
    await assert.rejects(
      excavateTemplate.invoke({
        operationId: "op-stairs-no-dir",
        inputs: { mode: "stairs_down", length: 2, authorization: { edit: true } },
        reservedEffects: [],
      }),
      /direction/i
    );

    const descendResult = await service.descend({
      target: { x: 0, y: 72, z: 0 },
      maxDrop: 4,
    });
    assert.equal(descendResult.status, "blocked");
    assert.equal(descendResult.stopReason, "target_requires_dig_or_climb");
    assert.match(descendResult.summary, /shaft_down/);
  });
});
