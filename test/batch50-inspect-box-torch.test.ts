import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { readContractDefinition, validateDataValue } from "@ludensagent/capabilities/validation/contracts";
import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { isBlockVisuallyObserved } from "../src/perception/blocks.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

test("world.inspect_box summarizes the visible span of a wall cut off by the scan ceiling", async () => {
  const blocks = Array.from({ length: 5 }, (_, row) => [0, 1, 2, 3].flatMap((x) =>
    [0, 1].map((z) => {
      const y = 63 + row;
      return x >= 2
        ? block("nether_bricks", { x, y, z })
        : block("air", { x, y, z }, { boundingBox: "empty", diggable: false });
    })
  )).flat();
  const transport = createActionTransport({ blocks });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);
  const capabilities = createMinecraftCapabilities({ body: adapter });

  const result = capabilities.inspectBox({
    min: { x: 0, y: 63, z: 0 },
    max: { x: 3, y: 67, z: 1 },
    includeEmpty: false,
  });

  assert.equal(result.status, "completed");
  assert.equal(result.cells.find(({ position }) => position.x === 3 && position.y === 65 && position.z === 0)?.status, "occluded");
  assert.match(result.summary, /nether_bricksx10\[x=2\.\.2,y=63\.\.67,z=0\.\.1 1x5x2,top_clipped\]@/);
  assert.match(result.summary, /floors=0/);
});

test("world.inspect_box shows the span of a flat platform with visible headroom and keeps small groups concise", async () => {
  const blocks = [0, 1].flatMap((x) => [0, 1].flatMap((z) => [
    block("nether_bricks", { x, y: 63, z }),
    block("air", { x, y: 64, z }, { boundingBox: "empty", diggable: false }),
    block("air", { x, y: 65, z }, { boundingBox: "empty", diggable: false }),
  ]));
  const transport = createActionTransport({ blocks });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);
  const capabilities = createMinecraftCapabilities({ body: adapter });
  const min = { x: 0, y: 63, z: 0 };

  const platform = capabilities.inspectBox({ min, max: { x: 1, y: 65, z: 1 } });
  assert.match(platform.summary, /nether_bricksx4\[x=0\.\.1,y=63\.\.63,z=0\.\.1 2x1x2\]@/);
  assert.match(platform.summary, /floors=4/);

  const smallGroup = capabilities.inspectBox({ min, max: { x: 1, y: 65, z: 0 } });
  assert.match(smallGroup.summary, /nether_bricksx2@\(0,63,0\),\(1,63,0\)/);
});

test("world.inspect_box fits the main topology facts from an 800-cell fortress room into 240 characters", async (t) => {
  const min = { x: -142, y: 67, z: -231 };
  const max = { x: -133, y: 74, z: -222 };
  const landmarks = ["oak_fence_gate", "ladder", "scaffolding", "nether_wart"];
  const blocks = Array.from({ length: 10 }, (_, column) => {
    const x = min.x + column;
    return Array.from({ length: 10 }, (_, row) => {
      const z = min.z + row;
      const boundary = x === min.x || x === max.x || z === min.z || z === max.z;
      const opening = (z === min.z && x >= -140 && x <= -138) || (x === max.x && z === -227);
      return Array.from({ length: 8 }, (_, level) => {
        const y = min.y + level;
        const position = { x, y, z };
        if (level === 0 || (boundary && !(opening && level <= 2))) {
          return block("nether_bricks", position);
        }
        if (z === -223 && y === 68) return block("nether_brick_fence", position);
        if (z === -228 && ((x === -139 && y === 68) || (x === -138 && y === 70))) {
          return block("nether_brick_stairs", position);
        }
        const landmark = landmarks[x + 141];
        if (z === -229 && y === 68 && landmark !== undefined) return block(landmark, position);
        return block("air", position);
      });
    }).flat();
  }).flat();
  const transport = createActionTransport({ blocks, position: { x: -137.5, y: 68, z: -226.5 } });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  await startActionAdapter(adapter, transport);

  const result = createMinecraftCapabilities({ body: adapter }).inspectBox({ min, max, includeEmpty: false });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.counts.total, 800);
  assert.ok(result.cells.filter(({ block: name }) => name === "nether_bricks").length >= 80);
  assert.equal(result.cells.filter(({ block: name }) => name === "nether_brick_fence").length, 8);
  const summary = result.summary ?? "";
  assert.match(summary.slice(0, 240),
    /open_sides=N\(3\)@\(-138,68,-231\),E@\(-133,68,-227\) stairs=y68\.\.70@\(-139,68,-228\)->\(-138,70,-228\) floors=\d+/);
  assert.match(summary, /floors=.* air_y=68\.\.74 \[nether_brick_fencex8/);
  const masonryIndex = summary.indexOf("nether_bricksx");
  for (const name of ["nether_brick_stairs", ...landmarks]) {
    const index = summary.indexOf(name);
    assert.ok(index >= 0 && (masonryIndex < 0 || index < masonryIndex),
      `${name} should outrank bulk masonry in ${summary}`);
  }
});

test("world.inspect_box uses the nearest visible stair at each height even with little visible air", async (t) => {
  const blocks = [
    ...[-2, -1, 0, 1, 2].map((x) => block("air", { x, y: 65, z: 0 })),
    block("nether_brick_stairs", { x: -1, y: 64, z: 0 }, { props: { half: "bottom" } }),
    block("nether_brick_stairs", { x: 1, y: 64, z: 0 }, { props: { half: "bottom" } }),
    block("air", { x: -1, y: 66, z: 0 }),
    block("stone", { x: 0, y: 66, z: 0 }),
    block("stone_brick_stairs", { x: -2, y: 66, z: 0 }, { props: { half: "top" } }),
    block("stone_brick_stairs", { x: 1, y: 66, z: 0 }, { props: { half: "top" } }),
    block("stone_brick_stairs", { x: 0, y: 67, z: 0 }),
  ];
  const transport = createActionTransport({ blocks });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  await startActionAdapter(adapter, transport);
  const capabilities = createMinecraftCapabilities({ body: adapter });
  const min = { x: -2, y: 64, z: 0 };
  const result = capabilities.inspectBox({ min, max: { x: 2, y: 67, z: 0 } });

  assert.ok(result.counts.empty < 8, result.summary);
  for (const [x, y] of [[-1, 64], [1, 64], [-2, 66], [1, 66]]) {
    assert.equal(result.cells.find(({ position }) => position.x === x && position.y === y)?.status,
      "observed", `stair at (${x},${y},0)`);
  }
  assert.deepEqual(result.cells.find(({ position }) => position.x === 0 && position.y === 67), {
    position: { x: 0, y: 67, z: 0 }, status: "occluded",
  });
  assert.match(result.summary, / stairs=y64\.\.66@\(-1,64,0\)->\(1,66,0\) \[/);
  const flat = capabilities.inspectBox({ min, max: { x: 2, y: 64, z: 0 } });
  assert.match(flat.summary, /nether_brick_stairs\(bottom\)x2/);
  assert.doesNotMatch(flat.summary, / stairs=/);
});

test("world.inspect_box samples spatially dispersed floor coordinates while preserving the nearest anchor", async (t) => {
  const cases = [
    {
      label: "7x7 open floor centered on player spans opposite corners instead of adjacent feet cells",
      min: { x: 0, y: 63, z: 0 },
      max: { x: 6, y: 65, z: 6 },
      position: { x: 3.5, y: 64, z: 3.5 },
      blocks: Array.from({ length: 7 }, (_, x) =>
        Array.from({ length: 7 }, (_, z) => [
          block("grass_block", { x, y: 63, z }),
          block("air", { x, y: 64, z }),
          block("air", { x, y: 65, z }),
        ]).flat()
      ).flat(),
      expectedPrefix: "floors=49@(3,63,3),(0,63,0),(6,63,6)",
    },
    {
      label: "9-block corridor samples nearest end, far end, and midpoint",
      min: { x: 0, y: 63, z: 0 },
      max: { x: 8, y: 65, z: 0 },
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: Array.from({ length: 9 }, (_, x) => [
        block("stone", { x, y: 63, z: 0 }),
        block("air", { x, y: 64, z: 0 }),
        block("air", { x, y: 65, z: 0 }),
      ]).flat(),
      expectedPrefix: "floors=9@(0,63,0),(8,63,0),(4,63,0)",
    },
    {
      label: "3 or fewer floor cells are kept verbatim in distance order",
      min: { x: 0, y: 63, z: 0 },
      max: { x: 2, y: 66, z: 0 },
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: Array.from({ length: 3 }, (_, x) => [
        block("stone", { x, y: 63, z: 0 }),
        block("air", { x, y: 64, z: 0 }),
        block("air", { x, y: 65, z: 0 }),
        block("air", { x, y: 66, z: 0 }),
      ]).flat(),
      expectedPrefix: "floors=3@(0,63,0),(1,63,0),(2,63,0)",
    },
  ] as const;

  for (const tc of cases) {
    const transport = createActionTransport({ blocks: tc.blocks, position: tc.position });
    const adapter = createActionAdapter(transport);
    t.after(() => adapter.shutdown());
    await startActionAdapter(adapter, transport);
    const result = createMinecraftCapabilities({ body: adapter }).inspectBox({
      min: tc.min,
      max: tc.max,
      includeEmpty: false,
    });
    assert.equal(result.status, "completed", `${tc.label}: ${result.summary}`);
    assert.ok(result.summary.includes(tc.expectedPrefix), `${tc.label}: got ${result.summary}`);
  }
});

test("world.inspect_box prioritizes placed torches and lanterns over bulk terrain and disperses truncated block coordinates", async (t) => {
  const blocks: ReturnType<typeof block>[] = [];
  for (let x = 0; x <= 6; x += 1) {
    for (let z = 0; z <= 6; z += 1) {
      blocks.push(block("grass_block", { x, y: 63, z }));
      blocks.push(block("air", { x, y: 64, z }));
      blocks.push(block("air", { x, y: 65, z }));
    }
  }
  const setBlock = (name: string, x: number, y: number, z: number) => {
    const idx = blocks.findIndex((b) => b.position.x === x && b.position.y === y && b.position.z === z);
    const next = block(name, { x, y, z });
    if (idx >= 0) blocks[idx] = next;
    else blocks.push(next);
  };
  // Add 6 torches across the floor (4 clustered near origin + 2 at far corners), 2 wall_torches, 1 lantern.
  for (const [x, z] of [[0, 0], [1, 0], [0, 1], [1, 1], [6, 0], [6, 6]] as const) {
    setBlock("torch", x, 64, z);
  }
  setBlock("wall_torch", 3, 64, 0);
  setBlock("wall_torch", 3, 64, 6);
  setBlock("lantern", 0, 64, 6);

  const transport = createActionTransport({ blocks, position: { x: 3.5, y: 64, z: 3.5 } });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  await startActionAdapter(adapter, transport);

  const result = createMinecraftCapabilities({ body: adapter }).inspectBox({
    min: { x: 0, y: 63, z: 0 },
    max: { x: 6, y: 65, z: 6 },
    includeEmpty: false,
  });
  assert.equal(result.status, "completed", result.summary);
  const summary = result.summary;
  const grassIdx = summary.indexOf("grass_blockx49");
  assert.ok(grassIdx >= 0, summary);
  for (const label of ["torchx6", "wall_torchx2", "lanternx1"]) {
    const idx = summary.indexOf(label);
    assert.ok(idx >= 0 && idx < grassIdx, `${label} must outrank grass_block in ${summary}`);
  }
  // Truncated torchx6 (limit 4) must include the far corners (6,64,6) and (6,64,0), not just the 4 origin-adjacent torches.
  const torchGroup = summary.match(/torchx6\[[^\]]+\]@[^;]+/)?.[0] ?? "";
  assert.ok(torchGroup.includes("(6,64,6)"), `expected far torch corner in ${torchGroup}`);
  assert.ok(torchGroup.includes("(6,64,0)"), `expected east torch corner in ${torchGroup}`);
  assert.ok(torchGroup.includes(",+2"), `expected +2 remainder in ${torchGroup}`);

  // Truncated grass_blockx49 (limit 4) must show dispersed corners across the 7x7 grid, not 4 adjacent scan cells.
  const grassGroup = summary.match(/grass_blockx49\[[^\]]+\]@[^;\]]+/)?.[0] ?? "";
  assert.ok(grassGroup.includes("(3,63,3)"), `expected nearest grass anchor in ${grassGroup}`);
  assert.ok(grassGroup.includes("(0,63,0)") && grassGroup.includes("(6,63,6)"), `expected opposite corners in ${grassGroup}`);
});

test("world.inspect_box reports visible supported openings on the cardinal faces", async (t) => {
  const straight = ["##..#", "##..#", "##..#", "##..#", "##..#"];
  for (const {
    name, rows, expected, includeEmpty = true, maxY = 65, observerY = 64, evidence = [],
  } of [
    {
      name: "north-south corridor reports counts and nearest cells even with air omitted",
      rows: straight,
      expected: "N(2)@(1,64,-2),S(2)@(1,64,2)",
      includeEmpty: false,
    },
    {
      name: "T-junction lists north, east and south in cardinal order",
      rows: ["##..#", "##..#", "##...", "##..#", "##..#"],
      expected: "N(2)@(1,64,-2),E@(2,64,0),S(2)@(1,64,2)",
    },
    {
      name: "west opening uses the minimum x face",
      rows: ["#####", "##..#", "....#", "##..#", "#####"],
      expected: "W@(-2,64,0)",
    },
    {
      name: "enclosed dead-end reports no observed openings",
      rows: ["#####", "#...#", "#...#", "#...#", "#####"],
      expected: "none",
      observerY: 65,
      evidence: [
        { position: { x: 1, y: 63, z: -2 }, status: "occluded", block: undefined },
        { position: { x: 1, y: 64, z: -2 }, status: "observed", block: "nether_bricks" },
      ],
    },
    {
      name: "a boundary triplet hidden by an interior pillar leaves enclosure unknown",
      rows: ["###.#", "#..P#", "#...#", "#...#", "#####"],
      expected: undefined,
      observerY: 65,
      evidence: [
        { position: { x: 1, y: 63, z: -2 }, status: "occluded", block: undefined },
        { position: { x: 1, y: 64, z: -2 }, status: "occluded", block: undefined },
        { position: { x: 1, y: 65, z: -2 }, status: "occluded", block: undefined },
      ],
    },
    {
      name: "an unloaded boundary triplet leaves enclosure unknown",
      rows: ["###?#", "#...#", "#...#", "#...#", "#####"],
      expected: undefined,
      observerY: 65,
      evidence: [
        { position: { x: 1, y: 63, z: -2 }, status: "not_loaded", block: undefined },
        { position: { x: 1, y: 64, z: -2 }, status: "not_loaded", block: undefined },
        { position: { x: 1, y: 65, z: -2 }, status: "not_loaded", block: undefined },
      ],
    },
    {
      name: "an observed water floor rules out the only clear boundary triplet",
      rows: ["###w#", "#...#", "#...#", "#...#", "#####"],
      expected: "none",
      includeEmpty: false,
      observerY: 65,
      evidence: [
        { position: { x: 1, y: 63, z: -2 }, status: "observed", block: "water" },
      ],
    },
    {
      name: "north exit behind an opaque wall stays hidden",
      rows: ["##.##", "#####", "##..#", "##..#", "##..#"],
      expected: "S(2)@(1,64,2)",
      evidence: [
        { position: { x: 0, y: 64, z: -2 }, status: "occluded", block: undefined },
        { position: { x: 0, y: 65, z: -2 }, status: "occluded", block: undefined },
      ],
    },
    {
      name: "visible north headroom above an occluded floor does not count",
      rows: ["##..#", "##bb#", "##..#", "##..#", "##..#"],
      expected: "S(2)@(1,64,2)",
      evidence: [
        { position: { x: 1, y: 63, z: -2 }, status: "occluded", block: undefined },
        { position: { x: 1, y: 64, z: -2 }, status: "observed", block: "air" },
        { position: { x: 1, y: 65, z: -2 }, status: "observed", block: "air" },
      ],
    },
    {
      name: "water and lava beneath clear boundary cells provide no support",
      rows: ["##wl#", "##..#", "##..#", "##..#", "##..#"],
      expected: "S(2)@(1,64,2)",
      evidence: [
        { position: { x: 0, y: 63, z: -2 }, status: "observed", block: "water" },
        { position: { x: 1, y: 63, z: -2 }, status: "observed", block: "lava" },
      ],
    },
    {
      name: "thin slice with clipped headroom omits the opening field",
      rows: straight,
      expected: undefined,
      maxY: 64,
    },
  ]) {
    await t.test(name, async () => {
      const blocks = rows.flatMap((row, z) => [...row].flatMap((tile, x) => {
        const column = { x: x - 2, z: z - 2 };
        // Sight from above the walls can verify the corners of the enclosure.
        const above = block(tile === "P" ? "nether_bricks" : "air", { ...column, y: 66 });
        if (tile === "?") return [above];
        const floor = tile === "w" ? "water" : tile === "l" ? "lava" : "nether_bricks";
        const clearance = tile === "#" || tile === "P" ? "nether_bricks" : "air";
        return [
          block(floor, { ...column, y: 63 }),
          block(tile === "b" ? "nether_bricks" : clearance, { ...column, y: 64 }),
          block(clearance, { ...column, y: 65 }),
          above,
        ];
      }));
      const transport = createActionTransport({ blocks, position: { x: 1.25, y: observerY, z: 0.5 } });
      const adapter = createActionAdapter(transport);
      await startActionAdapter(adapter, transport);
      try {
        const result = createMinecraftCapabilities({ body: adapter }).inspectBox({
          min: { x: -2, y: 63, z: -2 },
          max: { x: 2, y: maxY, z: 2 },
          includeEmpty,
        });
        assert.equal(result.status, "completed");
        assert.match(result.summary, /floors=[1-9]/);
        for (const { position, status, block: name } of evidence) {
          const cell = result.cells.find(({ position: { x, y, z } }) =>
            x === position.x && y === position.y && z === position.z
          );
          assert.equal(cell?.status, status, JSON.stringify(position));
          assert.equal(cell?.block, name, JSON.stringify(position));
        }
        assert.equal(result.summary?.match(/ open_sides=(\S+)/)?.[1], expected, result.summary);
      } finally {
        await adapter.shutdown();
      }
    });
  }
});

test("inspectBox and its Base output contract preserve the native eye state of each visible end portal frame", async (t) => {
  const frames = [
    { x: -1, facing: "north", eye: true },
    { x: 1, facing: "south", eye: false },
  ];
  const transport = createActionTransport({ blocks: [
    block("air", { x: 0, y: 65, z: 0 }),
    block("wall_torch", { x: 0, y: 65, z: 1 }, { props: { facing: "west" } }),
    ...frames.map(({ x, facing, eye }) =>
      block("end_portal_frame", { x, y: 65, z: 0 }, { props: { facing, eye } })
    ),
  ] });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  await startActionAdapter(adapter, transport);

  const capabilities = createMinecraftCapabilities({ body: adapter });
  const inputs = { min: { x: -1, y: 65, z: 0 }, max: { x: 1, y: 65, z: 1 } };
  const result = capabilities.inspectBox(inputs);
  assert.equal(result.status, "completed", result.summary);
  assert.match(result.summary, /end_portal_frame\(eye=true\)x1@\(-1,65,0\)/, result.summary);
  assert.match(result.summary, /end_portal_frame\(eye=false\)x1@\(1,65,0\)/, result.summary);
  for (const { x, facing, eye } of frames) {
    const cell = result.cells.find(({ position }) => position.x === x && position.z === 0);
    assert.equal(cell?.block, "end_portal_frame", `frame at x=${x}`);
    assert.deepEqual(cell.properties, { facing, eye }, `frame at x=${x}`);
  }
  assert.deepEqual(result.cells.find(({ block }) => block === "wall_torch")?.properties, { facing: "west" });

  const template = createMinecraftBaseTemplates({
    actions: adapter.actions,
    capabilities: () => capabilities,
    environment: () => ({ ...adapter.readEnvironmentIdentity(), worldGeneration: "test" }),
  }).find(({ implementationId }) => implementationId === "minecraft.base.inspect_box");
  assert.ok(template);
  const { output } = await template.invoke({ operationId: "inspect-portal-frames", inputs, reservedEffects: [] });
  assert.partialDeepStrictEqual(output, { cells: result.cells });
  const asset: unknown = JSON.parse(await readFile(new URL(
    "../assets/contracts/minecraft-java-1.20.1/inspect-box.output.contract.json", import.meta.url
  ), "utf8"));
  const contract = readContractDefinition(asset, { id: "ludens.minecraft.java.contract.world.inspect_box.output", version: "1" });
  validateDataValue(contract.output, output, "inspect_box output");
});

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
    assert.match(result.summary, /wheat\(age=7\/7,mature\)x1@\(2,64,0\)/, result.summary);
    assert.match(result.summary, /farmland\(moisture=7\/7\)x1@\(2,63,0\)/, result.summary);
  });

  await t.test("rejects invalid bounds with a swap or corridor slice hint", async (boundsTest) => {
    for (const { name, min, max, diagnostic } of [
      {
        name: "inverted negative coordinates",
        min: { x: -123, y: 57, z: -218 },
        max: { x: -120, y: 60, z: -224 },
        diagnostic: "min coordinates must be <= max coordinates on every axis; swap to min={x:-123,y:57,z:-224}, max={x:-120,y:60,z:-218}",
      },
      {
        name: "oversized inclusive volume",
        min: { x: 0, y: 60, z: 0 },
        max: { x: 10, y: 69, z: 9 },
        diagnostic: "inspect box volume 1100 (11x10x10) exceeds maximum 1024 cells (e.g. 10x10x10 = 1000, room 12x8x10 = 960, or narrow corridor slice 4x4x64 = 1024)",
      },
    ]) {
      await boundsTest.test(name, () => {
        const result = capabilities.inspectBox({ min, max });
        assert.equal(result.status, "rejected");
        assert.equal(result.stopReason, "invalid_input");
        assert.equal(result.summary, diagnostic);
      });
    }
  });

  await t.test("accepts a box at the 1024-cell limit", () => {
    const result = capabilities.inspectBox({
      min: { x: 0, y: 60, z: -8 },
      max: { x: 7, y: 67, z: 7 },
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.counts.total, 1024);
  });

  await t.test("blocks out-of-range boxes", () => {
    const withinRange = capabilities.inspectBox({
      min: { x: 23, y: 65, z: 0 },
      max: { x: 23, y: 65, z: 0 },
    });
    assert.equal(withinRange.status, "completed");

    const beyondRange = capabilities.inspectBox({
      min: { x: 25, y: 65, z: 0 },
      max: { x: 25, y: 65, z: 0 },
    });
    assert.equal(beyondRange.stopReason, "out_of_range");

    const farAway = capabilities.inspectBox({
      min: { x: 30, y: 64, z: 0 },
      max: { x: 31, y: 65, z: 1 },
    });
    assert.equal(farAway.status, "blocked");
    assert.equal(farAway.stopReason, "out_of_range");
  });

  await adapter.shutdown();
});

test("world.inspect_box aggregates age-staged crops into one notable age-distribution group and retains farmland ahead of bulk terrain", async (t) => {
  const cases = [
    {
      label: "mixed-age wheat field plus hydrated farmland stays visible despite 6+ bulk and fixture groups",
      wheatAges: [6, 5, 5, 1, 1, 1, 0] as readonly (number | undefined)[],
      moisture: 7,
      expectedFragments: [
        "wheat(ages: 6/7 x1, 5/7 x2, 1/7 x3, 0/7 x1)x7",
        "farmland(moisture=7/7)x7",
      ],
      absentFragments: ["wheat(age=6/7)x1", "wheat(age=1/7)x3"],
    },
    {
      label: "mixed mature and immature wheat marks mature bucket explicitly",
      wheatAges: [7, 7, 6, 1] as readonly (number | undefined)[],
      moisture: 7,
      expectedFragments: [
        "wheat(ages: 7/7(mature) x2, 6/7 x1, 1/7 x1)x4",
        "farmland(moisture=7/7)x4",
      ],
      absentFragments: ["wheat(age=7/7,mature)x2"],
    },
    {
      label: "uniform-age wheat keeps single-state label format",
      wheatAges: [3, 3, 3] as readonly (number | undefined)[],
      moisture: 0,
      expectedFragments: [
        "wheat(age=3/7)x3",
        "farmland(moisture=0/7,dry)x3",
      ],
      absentFragments: ["wheat(ages:"],
    },
    {
      label: "mixed known and unknown wheat ages appends unknown bucket",
      wheatAges: [6, undefined] as readonly (number | undefined)[],
      moisture: 7,
      expectedFragments: [
        "wheat(ages: 6/7 x1, unknown x1)x2",
        "farmland(moisture=7/7)x2",
      ],
      absentFragments: ["wheat(age=6/7)x1"],
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (sub) => {
      const blocks = [
        // Open air around elevated observer at (0.5, 65, 0.5) and above the entire inspected plot.
        ...[0, 1, 2, 3, 4, 5, 6, 7].flatMap((x) =>
          [-3, -2, -1, 0, 1, 2].flatMap((z) =>
            [63, 64, 65, 66].map((y) => block("air", { x, y, z }, { boundingBox: "empty", diggable: false }))
          )
        ),
        // Populate 6+ bulk and notable terrain groups at y=62 so non-notable groups would be evicted past index 6.
        ...(["grass_block", "dirt", "stone", "cobblestone", "oak_planks", "water"] as const).flatMap((name, idx) =>
          [-2, -1, 0, 1, 2].map((dz) =>
            block(name, { x: 2 + idx, y: 62, z: dz }, name === "water" ? { boundingBox: "empty", props: { level: 0 } } : {})
          )
        ),
        block("wall_torch", { x: 4, y: 63, z: -3 }, { boundingBox: "empty", props: { facing: "east" } }),
        ...row.wheatAges.flatMap((age, idx) => {
          const x = 2 + (idx % 4);
          const z = -1 + Math.floor(idx / 4);
          return [
            block("farmland", { x, y: 63, z }, { props: { moisture: row.moisture } }),
            block("wheat", { x, y: 64, z }, { boundingBox: "empty", props: age === undefined ? {} : { age } }),
          ];
        }),
      ];
      const transport = createActionTransport({ blocks, position: { x: 0.5, y: 65, z: 0.5 } });
      const adapter = createActionAdapter(transport);
      await startActionAdapter(adapter, transport);
      sub.after(() => adapter.shutdown());
      const result = createMinecraftCapabilities({ body: adapter }).inspectBox({
        min: { x: 2, y: 62, z: -3 },
        max: { x: 7, y: 65, z: 2 },
        includeProperties: true,
      });
      assert.equal(result.status, "completed", `${row.label}: ${result.summary}`);
      for (const fragment of row.expectedFragments) {
        assert.ok(result.summary.includes(fragment), `${row.label}: missing "${fragment}" in "${result.summary}"`);
      }
      for (const absent of row.absentFragments) {
        assert.ok(!result.summary.includes(absent), `${row.label}: unexpected "${absent}" in "${result.summary}"`);
      }
    });
  }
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

  const nonAdjacentSupport = await capabilities.placeTorch({
    position: { x: 2, y: 64, z: 0 },
    support: { x: 2, y: 61, z: 0 },
    authorization: { edit: true },
  });
  assert.equal(nonAdjacentSupport.status, "rejected");
  assert.equal(nonAdjacentSupport.stopReason, "invalid_input");

  // Mismatched explicit support/face preserves the underlying action hint summary.
  const mismatch = await capabilities.placeTorch({
    position: { x: 2, y: 64, z: 0 },
    support: { x: 2, y: 63, z: 0 },
    face: "north",
    authorization: { edit: true },
    inventorySlot: 36,
  });
  assert.equal(mismatch.status, "rejected");
  assert.equal(mismatch.stopReason, "support_face_mismatch");
  assert.match(mismatch.summary, /visible clickable supports/i);

  const placed = await capabilities.placeTorch({
    position: { x: 2, y: 64, z: 0 },
    authorization: { edit: true },
    inventorySlot: 36,
  });
  assert.equal(placed.status, "completed", placed.summary);
  assert.equal(placed.placed, true);

  // Lone face derives the unique orthogonal floor support and places cleanly.
  const loneFace = await capabilities.placeTorch({
    position: { x: 1, y: 64, z: 0 },
    face: "up",
    authorization: { edit: true },
    inventorySlot: 36,
  });
  assert.equal(loneFace.status, "completed", loneFace.summary);
  assert.equal(loneFace.placed, true);

  // Placing a torch inside the player's own 1-wide cell (body overlap) succeeds.
  const inOwnCell = await capabilities.placeTorch({
    position: { x: 0, y: 64, z: 0 },
    support: { x: 0, y: 63, z: 0 },
    authorization: { edit: true },
    inventorySlot: 36,
  });
  assert.equal(inOwnCell.status, "completed", inOwnCell.summary);
  assert.equal(inOwnCell.placed, true);

  await adapter.shutdown();
});

test("block.place_torch confirms the block produced by the successful support face", async (t) => {
  for (const [label, y, face, observed, reasons] of [
    ["floor", 64, "up", "torch", [null]],
    ["wall", 64, "north", "wall_torch", [null]],
    ["wall after an inaccessible floor", 66, undefined, "wall_torch", ["support_face_not_visible", null]],
    ["unexpected wall block", 64, "north", "redstone_wall_torch", ["unexpected_block"]],
  ] as const) {
    await t.test(label, async (caseTest) => {
      const position = { x: 1, y, z: 0 };
      const transport = createActionTransport({
        blocks: [
          block("air", { x: 0, y: 65, z: 0 }),
          block("air", { x: 0, y: 66, z: 0 }),
          block("air", { x: 1, y: 65, z: 0 }),
          block("air", position),
          block("stone", { x: 1, y: y - 1, z: 0 }),
          block("stone", { x: 1, y, z: 1 }),
        ],
        items: [{ name: "torch", count: 2, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      caseTest.after(() => adapter.shutdown());
      if (observed === "redstone_wall_torch") {
        const setBlock = bot.setBlock.bind(bot);
        bot.setBlock = (placed) => setBlock({ ...placed, name: observed });
      }
      const result = await createMinecraftCapabilities({ body: adapter }).placeTorch({
        position, face, inventorySlot: 36, authorization: { edit: true },
      });
      assert.deepEqual(result.actions.map((action) => action.stopReason), reasons, result.summary);
      assert.equal(bot.calls.filter((call) => call.method === "placeBlock").length, 1);
      assert.equal(adapter.readBlocks([position]).facts[0].block, observed);
      if (observed === "redstone_wall_torch") {
        assert.equal(result.status, "unknown");
      } else {
        assert.equal(result.status, "completed", result.summary);
        assert.equal(result.placed, true);
        assert.equal(result.consumed, 1);
      }
    });
  }
});

test("block.place_torch rejects non-torch-supporting blocks, skips dirt_path when auto-selecting, and accepts wall_torch snap", async (t) => {
  const position = { x: 1, y: 64, z: 0 };
  const supportCases = [
    {
      label: "explicit dirt_path floor rejects support_missing before SDK and suggests adjacent wall support",
      floorBlock: "dirt_path",
      wallBlock: "stone",
      face: "up" as const,
      support: { x: 1, y: 63, z: 0 } as { x: number; y: number; z: number } | undefined,
      expectStatus: "blocked" as const,
      expectReason: "support_missing" as string | null,
      expectSummary: /dirt_path.*cannot support a floor torch.*valid solid supports: support=\(1,64,1\) face=north/,
      expectPlaceCalls: 0,
    },
    {
      label: "explicit farmland floor rejects support_missing before SDK",
      floorBlock: "farmland",
      wallBlock: "air",
      face: "up" as const,
      support: { x: 1, y: 63, z: 0 },
      expectStatus: "blocked" as const,
      expectReason: "support_missing",
      expectSummary: /farmland.*cannot support a floor torch/,
      expectPlaceCalls: 0,
    },
    {
      label: "explicit oak_leaves floor rejects support_missing before SDK",
      floorBlock: "oak_leaves",
      wallBlock: "air",
      face: "up" as const,
      support: { x: 1, y: 63, z: 0 },
      expectStatus: "blocked" as const,
      expectReason: "support_missing",
      expectSummary: /oak_leaves.*cannot support a floor torch/,
      expectPlaceCalls: 0,
    },
    {
      label: "explicit acacia_fence side rejects wall torch support_missing",
      floorBlock: "air",
      wallBlock: "acacia_fence",
      face: "north" as const,
      support: { x: 1, y: 64, z: 1 },
      expectStatus: "blocked" as const,
      expectReason: "support_missing",
      expectSummary: /acacia_fence.*cannot support a wall torch/,
      expectPlaceCalls: 0,
    },
    {
      label: "explicit acacia_fence top allows floor torch placement",
      floorBlock: "acacia_fence",
      wallBlock: "air",
      face: "up" as const,
      support: { x: 1, y: 63, z: 0 },
      expectStatus: "completed" as const,
      expectReason: null,
      expectSummary: /read back a torch/,
      expectPlaceCalls: 1,
    },
    {
      label: "omitted support above dirt_path skips dirt_path and places wall_torch on adjacent stone",
      floorBlock: "dirt_path",
      wallBlock: "stone",
      face: undefined,
      support: undefined,
      expectStatus: "completed" as const,
      expectReason: null,
      expectSummary: /read back a torch/,
      expectPlaceCalls: 1,
    },
  ];
  for (const row of supportCases) {
    await t.test(row.label, async (caseTest) => {
      const transport = createActionTransport({
        blocks: [
          block("air", { x: 0, y: 64, z: 0 }),
          block("air", { x: 0, y: 65, z: 0 }),
          block("air", position),
          block(row.floorBlock, { x: 1, y: 63, z: 0 }, { boundingBox: row.floorBlock === "air" ? "empty" : "block" }),
          block(row.wallBlock, { x: 1, y: 64, z: 1 }, { boundingBox: row.wallBlock === "air" ? "empty" : "block" }),
        ],
        items: [{ name: "torch", count: 2, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      caseTest.after(() => adapter.shutdown());
      const result = await createMinecraftCapabilities({ body: adapter }).placeTorch({
        position,
        ...(row.support === undefined ? {} : { support: row.support }),
        ...(row.face === undefined ? {} : { face: row.face }),
        inventorySlot: 36,
        authorization: { edit: true },
      });
      assert.equal(result.status, row.expectStatus, result.summary);
      assert.equal(result.stopReason, row.expectReason, result.summary);
      assert.match(result.summary, row.expectSummary);
      assert.equal(bot.calls.filter((call) => call.method === "placeBlock").length, row.expectPlaceCalls);
    });
  }

  await t.test("server snapping floor torch onto adjacent wall as wall_torch confirms completed while non-torch unexpected_block stays unknown with receipt summary", async (caseTest) => {
    const snapCases = [
      {
        label: "wall_torch snap at exact cell confirms completed",
        placedName: "wall_torch",
        expectStatus: "completed" as const,
        expectStopReason: null as string | null,
        expectPlaced: true,
        expectSummary: /read back a torch/,
      },
      {
        label: "non-torch redstone_wall_torch stays unknown and preserves receipt summary detail",
        placedName: "redstone_wall_torch",
        expectStatus: "unknown" as const,
        expectStopReason: "unexpected_block",
        expectPlaced: false,
        expectSummary: /the torch placement effect is unknown \(.*redstone_wall_torch.*\)/,
      },
    ];
    for (const row of snapCases) {
      await caseTest.test(row.label, async (sub) => {
        const transport = createActionTransport({
          blocks: [
            block("air", { x: 0, y: 64, z: 0 }),
            block("air", { x: 0, y: 65, z: 0 }),
            block("air", position),
            block("stone", { x: 1, y: 63, z: 0 }),
            block("stone", { x: 1, y: 64, z: 1 }),
          ],
          items: [{ name: "torch", count: 2, slot: 36 }],
        });
        const adapter = createActionAdapter(transport);
        const bot = await startActionAdapter(adapter, transport);
        sub.after(() => adapter.shutdown());
        const setBlock = bot.setBlock.bind(bot);
        bot.setBlock = (placed) => setBlock({ ...placed, name: row.placedName });
        const result = await createMinecraftCapabilities({ body: adapter }).placeTorch({
          position,
          support: { x: 1, y: 63, z: 0 },
          face: "up",
          inventorySlot: 36,
          authorization: { edit: true },
        });
        assert.equal(result.status, row.expectStatus, result.summary);
        assert.equal(result.stopReason, row.expectStopReason, result.summary);
        assert.equal(result.placed, row.expectPlaced, result.summary);
        assert.match(result.summary, row.expectSummary);
      });
    }
  });
});

test("excavate stairs_up steps back slightly when floorBlock placement hits body_in_target", async () => {
  const world = new Map<string, string>();
  for (let x = -2; x <= 2; x += 1) {
    for (let z = -3; z <= 2; z += 1) {
      world.set(`${x},63,${z}`, "stone");
      for (let y = 64; y <= 67; y += 1) {
        world.set(`${x},${y},${z}`, "air");
      }
    }
  }
  const calls: string[] = [];
  let placeAttempts = 0;
  let playerY = 64;
  let playerZ = -0.95; // Toe overlaps z=-1 cell boundary when moving north.
  const body = {
    captureSnapshot: () =>
      ({
        captureId: "cap-exc",
        snapshotSeq: 1,
        capturedAt: 1_000,
        sourceId: "s",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "w",
        dimension: "overworld",
        onlineState: "online",
        scope: {
          radius: 8,
          maxEntities: 0,
          maxInventorySlots: 0,
          observations: 0,
          truncated: false,
          domains: ["self"],
        },
        completeness: "complete",
        observations: [
          {
            key: "self.position",
            subject: { kind: "self" },
            property: { namespace: "minecraft", name: "self.position" },
            status: "observed",
            value: {
              type: "json",
              schemaId: "minecraft.vec3.v1",
              value: { x: 0.5, y: playerY, z: playerZ },
            },
            origin: "local_sensor",
            observedAt: 1_000,
            method: "test",
            evidenceRef: "self.position",
          },
          {
            key: "inventory.slot:36",
            subject: { kind: "self" },
            property: { namespace: "minecraft", name: "inventory.slot" },
            status: "observed",
            value: {
              type: "json",
              schemaId: "minecraft.inventory_slot.v1",
              value: { slot: 36, name: "cobblestone", count: 8 },
            },
            origin: "local_sensor",
            observedAt: 1_000,
            method: "test",
            evidenceRef: "inventory.slot:36",
          },
        ],
      }) as never,
    readEnvironmentIdentity: () => ({
      worldIdentity: "w",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
    }),
    readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
      capturedAt: 1_000,
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      worldIdentity: "w",
      dimension: "overworld",
      onlineState: "online",
      facts: positions.map((p) => {
        const name = world.get(`${p.x},${p.y},${p.z}`) ?? "air";
        return {
          position: p,
          status: "observed" as const,
          block: name,
          stateId: name === "air" ? 0 : 1,
          diggable: name !== "air",
          properties: null,
          origin: "local_sensor" as const,
          method: "bot.blockAt" as const,
          observedAt: 1_000,
        };
      }),
    }),
    actions: {
      async placeCell(req: { position: { x: number; y: number; z: number }; item: string }) {
        placeAttempts += 1;
        calls.push(`place:${req.position.x},${req.position.y},${req.position.z}`);
        if (placeAttempts === 1) {
          return {
            actionId: "a-place-1",
            kind: "place_cell",
            status: "rejected",
            sdkOutcome: "not_invoked",
            observedOutcome: "not_observed",
            stopReason: "body_in_target",
            effectsKnown: true,
            attribution: "not_observed",
            evidenceRefs: [],
            summary: "body overlaps target",
          };
        }
        world.set(`${req.position.x},${req.position.y},${req.position.z}`, req.item);
        return {
          actionId: "a-place-2",
          kind: "place_cell",
          status: "completed",
          sdkOutcome: "returned",
          observedOutcome: "confirmed",
          stopReason: null,
          effectsKnown: true,
          attribution: "exact_target_effect",
          evidenceRefs: [],
          summary: "placed floor support",
        };
      },
      async moveStep(req: { direction: string; distance: number }) {
        calls.push(`move:${req.direction}:${req.distance}`);
        if (req.direction === "S") {
          playerZ += req.distance;
        } else if (req.direction === "N") {
          playerZ -= req.distance;
          playerY = 65;
        }
        return {
          actionId: "a-move-1",
          kind: "move_step",
          status: "completed",
          sdkOutcome: "returned",
          observedOutcome: "confirmed",
          stopReason: null,
          effectsKnown: true,
          attribution: "exact_target_effect",
          evidenceRefs: [],
          summary: "moved",
        };
      },
    },
  };
  const capabilities = createMinecraftCapabilities({ body: body as never });
  const result = await capabilities.excavate({
    direction: "N",
    mode: "stairs_up",
    length: 1,
    floorBlock: { item: "cobblestone", inventorySlot: 36 },
    authorization: { edit: true, maxActions: 12 },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(calls.slice(0, 3), [
    "place:0,64,-2",
    "move:S:0.45",
    "place:0,64,-2",
  ]);
  assert.equal(world.get("0,64,-2"), "cobblestone");
});

test("excavate resolves a hotbar slot for fungible multi-stack floorBlock and fails closed on non-fungible stacks", async () => {
  const cases = [
    {
      label: "fungible multi-stack prefers hotbar slot 41 over main-inventory slot 27",
      slotObservations: [
        {
          key: "inventory.slot.27",
          value: { name: "cobblestone", count: 64 },
        },
        {
          key: "inventory.slot.41",
          value: { name: "cobblestone", count: 32 },
        },
      ],
      expectedSlot: 41,
    },
    {
      label: "non-fungible stack with customName fails closed (omits inventorySlot)",
      slotObservations: [
        {
          key: "inventory.slot.27",
          value: { name: "cobblestone", count: 16, customName: "Lucky Cobble" },
        },
        {
          key: "inventory.slot.41",
          value: { name: "cobblestone", count: 32 },
        },
      ],
      expectedSlot: undefined,
    },
  ];

  for (const tc of cases) {
    const world = new Map<string, string>([
      ["0,63,0", "stone"],
      ["0,63,-1", "air"],
      ["0,64,-1", "air"],
      ["0,65,-1", "air"],
      ["0,66,-1", "stone"],
    ]);
    let observedPlaceSlot: number | undefined = -1;
    const body = {
      captureSnapshot: () =>
        ({
          captureId: "cap-floor-slot",
          snapshotSeq: 1,
          capturedAt: 1_000,
          sourceId: "s",
          sourceEpoch: 1,
          environmentRevision: "rev-1",
          worldIdentity: "w",
          dimension: "overworld",
          onlineState: "online",
          scope: {
            radius: 8,
            maxEntities: 0,
            maxInventorySlots: 0,
            observations: 0,
            truncated: false,
            domains: ["self", "inventory"],
          },
          completeness: "complete",
          observations: [
            {
              key: "self.position",
              subject: { kind: "self" },
              property: { namespace: "minecraft", name: "self.position" },
              status: "observed",
              value: {
                type: "json",
                schemaId: "minecraft.vec3.v1",
                value: { x: 0.5, y: 64, z: 0.5 },
              },
              origin: "local_sensor",
              observedAt: 1_000,
              method: "test",
              evidenceRef: "self.position",
            },
            ...tc.slotObservations.map((entry) => ({
              key: entry.key,
              subject: { kind: "self" },
              property: { namespace: "minecraft", name: entry.key },
              status: "observed",
              value: {
                type: "json",
                schemaId: "minecraft.inventory_slot.v1",
                value: entry.value,
              },
              origin: "local_sensor",
              observedAt: 1_000,
              method: "test",
              evidenceRef: entry.key,
            })),
          ],
        }) as never,
      readEnvironmentIdentity: () => ({
        worldIdentity: "w",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
      }),
      readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
        capturedAt: 1_000,
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "w",
        dimension: "overworld",
        onlineState: "online",
        facts: positions.map((p) => {
          const name = world.get(`${p.x},${p.y},${p.z}`) ?? "air";
          return {
            position: p,
            status: "observed" as const,
            block: name,
            stateId: name === "air" ? 0 : 1,
            diggable: name !== "air",
            properties: null,
            origin: "local_sensor" as const,
            method: "bot.blockAt" as const,
            observedAt: 1_000,
          };
        }),
      }),
      actions: {
        async placeCell(req: {
          position: { x: number; y: number; z: number };
          item: string;
          inventorySlot?: number;
        }) {
          observedPlaceSlot = req.inventorySlot;
          world.set(`${req.position.x},${req.position.y},${req.position.z}`, req.item);
          return {
            actionId: "a-place-slot",
            kind: "place_cell",
            status: "completed",
            sdkOutcome: "returned",
            observedOutcome: "confirmed",
            stopReason: null,
            effectsKnown: true,
            attribution: "exact_target_effect",
            evidenceRefs: [],
            summary: "placed floor support",
          };
        },
      },
    };
    const capabilities = createMinecraftCapabilities({ body: body as never });
    await capabilities.excavate({
      direction: "N",
      mode: "tunnel",
      length: 1,
      floorBlock: { item: "cobblestone" },
      authorization: { edit: true, maxActions: 8 },
    });
    assert.equal(observedPlaceSlot, tc.expectedSlot, tc.label);
  }
});

test("gather no_observed_target reports direct-LOS scope and remembered spatial anchors, and pickup explains vanished drops", async () => {
  const transport = createActionTransport({
    blocks: [block("stone", { x: 0, y: 63, z: 0 })],
  });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);
  const capabilities = createMinecraftCapabilities({
    body: adapter,
    spatial: {
      ingestSnapshot: async () => ({ ok: true }),
      createScope: (spaceId: string) => ({ spaceId } as never),
      searchAnchors: async () => ({
        anchors: [
          {
            category: "resource",
            label: "coal_ore",
            coordinates: [4, 63, 0],
            observedAt: 1_000,
          } as never,
        ],
        truncated: false,
        diagnostics: {} as never,
      }),
    },
  });

  const gathered = await capabilities.gather({
    block: "coal_ore",
    count: 1,
    maxRadius: 16,
    authorization: { edit: true, maxActions: 8 },
  });
  assert.equal(gathered.status, "blocked");
  assert.equal(gathered.stopReason, "no_observed_target");
  assert.match(gathered.summary, /direct line of sight/i);
  assert.match(gathered.summary, /previously observed in spatial memory.*\(4,63,0\)/i);

  const picked = await capabilities.pickup({
    delegationId: "pickup-vanished-1",
    entityId: 999,
  });
  assert.equal(picked.status, "blocked");
  assert.equal(picked.stopReason, "drop_not_observed");
  assert.match(picked.summary, /not currently visible within 32m.*occluded behind terrain\/foliage.*compare your inventory count/i);

  // Direct test of isBlockVisuallyObserved inset-corner sampling vs zero-xray solid wall:
  // Eye at (1.65, 65.62, 2.5), target stone at (2, 65, 0) has dirt at (1, 65, 1) and (1, 65, 0)
  // blocking the west face and south-face center ray (at z=2, x=1.93 hits dirt), while the
  // south-east inset corner (2.8, 65.5, 0.98) passes through air at (2, 65, 2) -> (2, 65, 1).
  const partialWorld = new Map<string, string>([
    ["2,65,0", "stone"],
    ["1,65,0", "dirt"],
    ["1,65,1", "dirt"],
  ]);
  assert.equal(
    isBlockVisuallyObserved(
      (x, y, z) => partialWorld.get(`${x},${y},${z}`) ?? "air",
      { x: 1.65, y: 65.62, z: 2.5 },
      { x: 2, y: 65, z: 0 }
    ),
    true
  );
  const walledWorld = new Map<string, string>([
    ["3,65,0", "diamond_ore"],
    ["2,65,0", "stone"],
    ["4,65,0", "stone"],
    ["3,64,0", "stone"],
    ["3,66,0", "stone"],
    ["3,65,-1", "stone"],
    ["3,65,1", "stone"],
  ]);
  assert.equal(
    isBlockVisuallyObserved(
      (x, y, z) => walledWorld.get(`${x},${y},${z}`) ?? "air",
      { x: 0.5, y: 65.62, z: 0.5 },
      { x: 3, y: 65, z: 0 }
    ),
    false
  );

  await adapter.shutdown();
});

test("excavate stairs_up clears final landing headroom, flushes ceiling/support to spatial, skips overhang sideways centering, and reports action_budget sizing", async () => {
  const world = new Map<string, string>();
  for (let x = -2; x <= 5; x += 1) {
    for (let y = 38; y <= 48; y += 1) {
      for (let z = -2; z <= 2; z += 1) {
        world.set(`${x},${y},${z}`, "stone");
      }
    }
  }
  world.set("0,40,0", "air");
  world.set("0,41,0", "air");
  let pos = { x: 0.5, y: 40, z: 0.5 };
  const minedKeys: string[] = [];
  const sampledSpatialKeys = new Set<string>();

  const makeBody = () => ({
    readEnvironmentIdentity: () => ({
      worldIdentity: "w",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
    }),
    captureSnapshot: (opts?: { sampleCells?: readonly { x: number; y: number; z: number }[] }) => {
      for (const c of opts?.sampleCells ?? []) {
        sampledSpatialKeys.add(`${c.x},${c.y},${c.z}`);
      }
      return {
        captureId: `cap-${minedKeys.length}`,
        observations: [
          {
            key: "self.position",
            status: "observed",
            value: { type: "json", schemaId: "minecraft.vec3.v1", value: { ...pos } },
          },
          {
            key: "self.held_item",
            status: "observed",
            value: {
              type: "json",
              schemaId: "minecraft.inventory_slot.v1",
              value: { name: "iron_pickaxe", count: 1 },
            },
          },
        ],
      } as never;
    },
    readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
      onlineState: "online" as const,
      capturedAt: 1000,
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      worldIdentity: "w",
      dimension: "overworld",
      facts: positions.map((p) => {
        const name = world.get(`${p.x},${p.y},${p.z}`) ?? "stone";
        return {
          position: p,
          status: "observed" as const,
          block: name,
          stateId: name === "air" ? 0 : 1,
          diggable: name !== "air",
          properties: null,
          origin: "local_sensor" as const,
          method: "bot.blockAt" as const,
          observedAt: 1000,
        };
      }),
    }),
    actions: {
      look: async () => { throw new Error("unused"); },
      pressKeys: async () => { throw new Error("unused"); },
      placeCell: async () => { throw new Error("unused"); },
      interact: async () => { throw new Error("unused"); },
      useItem: async () => { throw new Error("unused"); },
      useItemHold: async () => { throw new Error("unused"); },
      hitEntity: async () => { throw new Error("unused"); },
      equip: async () => { throw new Error("unused"); },
      dismount: async () => { throw new Error("unused"); },
      walkWaypoints: async (req: { waypoints: readonly { x: number; y: number; z: number }[] }) => {
        const wp = req.waypoints[req.waypoints.length - 1]!;
        pos = { x: wp.x, y: wp.y, z: wp.z };
        return {
          actionId: "walk-1",
          actionType: "walk_waypoints",
          status: "completed",
          sdkOutcome: "returned",
          observedOutcome: "confirmed",
          stopReason: null,
          expectedEffects: [],
          observedEffects: [],
          effectsKnown: true,
          attribution: "exact_target_effect",
          evidenceRefs: [],
          resourceChanges: [],
          summary: "stepped",
        } as never;
      },
      mineCell: async (req: { position: { x: number; y: number; z: number } }) => {
        const key = `${req.position.x},${req.position.y},${req.position.z}`;
        minedKeys.push(key);
        world.set(key, "air");
        return {
          actionId: `mine-${minedKeys.length}`,
          actionType: "mine_cell",
          status: "completed",
          sdkOutcome: "returned",
          observedOutcome: "confirmed",
          stopReason: null,
          expectedEffects: [],
          observedEffects: [],
          effectsKnown: true,
          attribution: "exact_target_effect",
          evidenceRefs: [],
          resourceChanges: [],
          summary: `mined ${key}`,
        } as never;
      },
    },
  });

  const caps = createMinecraftCapabilities({
    body: makeBody() as never,
    spatial: {
      ingestSnapshot: async () => undefined,
    } as never,
  });

  const up = await caps.excavate({
    direction: "E",
    mode: "stairs_up",
    length: 2,
    authorization: { edit: true, maxActions: 12 },
  });
  assert.equal(up.status, "completed", up.summary);
  assert.equal(world.get("2,44,0"), "air", "final stairs_up step must clear landing cell.y + 2 headroom");
  assert.equal(sampledSpatialKeys.has("2,44,0"), true, "spatial flush must include landing headroom");
  assert.equal(sampledSpatialKeys.has("2,45,0"), true, "spatial flush must include ceiling above landing headroom");
  assert.equal(sampledSpatialKeys.has("0,39,0"), true, "spatial flush must include prior-step support");

  // Negative safety cases for final landing `cell.y + 2` headroom clearing:
  // (a) gravity block above (`y+3` is sand), (b) adjacent liquid next to `y+2`,
  // (c) `y+2` matches caller `stopOnBlocks`, (d) budget exactly consumed by main steps.
  const headroomNegativeCases: ReadonlyArray<{
    readonly label: string;
    readonly mutate: (w: Map<string, string>) => void;
    readonly maxActions: number;
    readonly stopOnBlocks?: readonly string[];
    readonly expectedBlock: string;
  }> = [
    {
      label: "sand at y+3 above landing headroom",
      mutate: (w) => { w.set("1,44,0", "sand"); },
      maxActions: 10,
      expectedBlock: "stone",
    },
    {
      label: "water adjacent to landing headroom",
      mutate: (w) => { w.set("1,43,1", "water"); },
      maxActions: 10,
      expectedBlock: "stone",
    },
    {
      label: "landing headroom matches stopOnBlocks",
      mutate: (w) => { w.set("1,43,0", "iron_ore"); },
      maxActions: 10,
      stopOnBlocks: ["iron_ore"],
      expectedBlock: "iron_ore",
    },
    {
      label: "action budget exhausted on main 3 cells",
      mutate: () => {},
      maxActions: 3,
      expectedBlock: "stone",
    },
  ];
  for (const tc of headroomNegativeCases) {
    world.clear();
    for (let x = -1; x <= 3; x += 1) {
      for (let y = 39; y <= 46; y += 1) {
        for (let z = -2; z <= 2; z += 1) {
          world.set(`${x},${y},${z}`, "stone");
        }
      }
    }
    world.set("0,40,0", "air");
    world.set("0,41,0", "air");
    tc.mutate(world);
    pos = { x: 0.5, y: 40, z: 0.5 };
    const negRes = await caps.excavate({
      direction: "E",
      mode: "stairs_up",
      length: 1,
      ...(tc.stopOnBlocks === undefined ? {} : { stopOnBlocks: tc.stopOnBlocks }),
      authorization: { edit: true, maxActions: tc.maxActions },
    });
    if (tc.stopOnBlocks !== undefined) {
      assert.equal(negRes.stopReason, "observed_stop_block", tc.label);
    } else {
      assert.equal(negRes.stopReason, tc.maxActions === 3 ? "action_budget" : "headroom_blocked", tc.label);
      assert.equal(negRes.residual, 1, tc.label);
    }
    assert.equal(
      world.get("1,43,0"),
      tc.expectedBlock,
      `${tc.label}: landing headroom (1,43,0) must remain untouched`
    );
  }

  // Under-budgeted stairs_up reports clear per-step action budget guidance.
  pos = { x: 0.5, y: 40, z: 0.5 };
  world.set("1,41,0", "stone");
  world.set("1,42,0", "stone");
  world.set("2,42,0", "stone");
  world.set("2,43,0", "stone");
  const underBudget = await caps.excavate({
    direction: "E",
    mode: "stairs_up",
    length: 4,
    authorization: { edit: true, maxActions: 2 },
  });
  assert.equal(underBudget.stopReason, "action_budget");
  assert.match(underBudget.summary, /each stairs_up step uses up to 3 block actions/);
  assert.match(underBudget.summary, /pass >= 13/);

  // Overhang start skips perpendicular centering waypoint over air.
  const capturedWaypoints: Array<readonly { x: number; y: number; z: number }[]> = [];
  const overhangWorld = new Map<string, string>([
    ["0,40,0", "air"],
    ["0,41,0", "air"],
    ["0,39,0", "air"],
    ["-1,39,0", "stone"],
    ["-1,40,0", "stone"],
    ["-1,41,0", "stone"],
    ["-1,42,0", "stone"],
  ]);
  let overhangPosition = { x: 0.5, y: 40, z: 0.16 };
  const overhangCaps = createMinecraftCapabilities({
    body: {
      ...makeBody(),
      captureSnapshot: () =>
        ({
          captureId: "cap-ov",
          observations: [
            {
              key: "self.position",
              status: "observed",
              value: { type: "json", schemaId: "minecraft.vec3.v1", value: { ...overhangPosition } },
            },
            {
              key: "self.held_item",
              status: "observed",
              value: {
                type: "json",
                schemaId: "minecraft.inventory_slot.v1",
                value: { name: "iron_pickaxe", count: 1 },
              },
            },
          ],
        }) as never,
      readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
        onlineState: "online" as const,
        capturedAt: 1000,
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "w",
        dimension: "overworld",
        facts: positions.map((p) => {
          const name = overhangWorld.get(`${p.x},${p.y},${p.z}`) ?? "air";
          return {
            position: p,
            status: "observed" as const,
            block: name,
            stateId: name === "air" ? 0 : 1,
            diggable: name !== "air",
            properties: null,
            origin: "local_sensor" as const,
            method: "bot.blockAt" as const,
            observedAt: 1000,
          };
        }),
      }),
      actions: {
        ...makeBody().actions,
        mineCell: async (req: { position: { x: number; y: number; z: number } }) => {
          overhangWorld.set(`${req.position.x},${req.position.y},${req.position.z}`, "air");
          return {
            actionId: "m-ov",
            actionType: "mine_cell",
            status: "completed",
            sdkOutcome: "returned",
            observedOutcome: "confirmed",
            stopReason: null,
            expectedEffects: [],
            observedEffects: [],
            effectsKnown: true,
            attribution: "exact_target_effect",
            evidenceRefs: [],
            resourceChanges: [],
            summary: "mined",
          } as never;
        },
        walkWaypoints: async (req: { waypoints: readonly { x: number; y: number; z: number }[] }) => {
          capturedWaypoints.push(req.waypoints);
          overhangPosition = req.waypoints.at(-1)!;
          return {
            actionId: "w-ov",
            actionType: "walk_waypoints",
            status: "completed",
            sdkOutcome: "returned",
            observedOutcome: "confirmed",
            stopReason: null,
            expectedEffects: [],
            observedEffects: [],
            effectsKnown: true,
            attribution: "exact_target_effect",
            evidenceRefs: [],
            resourceChanges: [],
            summary: "moved",
          } as never;
        },
      },
    } as never,
  });
  const ovRes = await overhangCaps.excavate({
    direction: "W",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true, maxActions: 6 },
  });
  assert.equal(ovRes.status, "completed", ovRes.summary);
  assert.equal(capturedWaypoints.length, 1);
  assert.equal(
    capturedWaypoints[0]!.length,
    1,
    "perched overhang excavate must aim directly at solid cleared cell instead of inserting a sideways centering waypoint over air"
  );
  assert.deepEqual(capturedWaypoints[0]![0], { x: -0.5, y: 40, z: 0.5 });
});

test("block.pillar rejects non-placeable tools upfront without dispatching pillarStep", async () => {
  let dispatched = 0;
  const caps = createMinecraftCapabilities({
    body: {
      readEnvironmentIdentity: () => ({
        worldIdentity: "w",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
      }),
      captureSnapshot: () => { throw new Error("should not capture for non-placeable tool"); },
      readBlocks: () => { throw new Error("unused"); },
      actions: {
        pillarStep: async () => {
          dispatched += 1;
          throw new Error("should not dispatch pillarStep");
        },
      },
    } as never,
  });

  for (const tool of ["iron_pickaxe", "stone_pickaxe", "minecraft:diamond_sword", "bow", "flint_and_steel"]) {
    const res = await caps.pillar({
      item: tool,
      steps: 2,
      authorization: { edit: true, maxActions: 2 },
    });
    assert.equal(res.status, "rejected", `${tool}: ${res.summary}`);
    assert.equal(res.stopReason, "non_placeable_item", tool);
    assert.match(res.summary, /does not mine upward/i, tool);
  }
  assert.equal(dispatched, 0);
});

test("block.excavate diagonal tunnel passes integer-only block coordinates to readBlocks (INC-003)", async (t) => {
  for (const direction of ["NE", "SE", "SW", "NW"] as const) {
    await t.test(direction, async () => {
      const mined = new Set<string>();
      let pos = { x: 0.5, y: 40, z: 0.5 };
      const caps = createMinecraftCapabilities({
        body: {
          readEnvironmentIdentity: () => ({
            worldIdentity: "w",
            dimension: "overworld",
            sourceEpoch: 1,
            environmentRevision: "rev-1",
          }),
          captureSnapshot: () => ({
            captureId: "cap-diag",
            capturedAt: 1000,
            onlineState: "online",
            sourceEpoch: 1,
            worldIdentity: "w",
            dimension: "overworld",
            environmentRevision: "rev-1",
            observations: [
              { key: "self.position", status: "observed", value: { type: "json", schemaId: "minecraft.vec3.v1", value: { ...pos } } },
              { key: "self.on_ground", status: "observed", value: { type: "boolean", value: true } },
              { key: "self.held_item", status: "observed", value: { type: "json", schemaId: "minecraft.inventory_slot.v1", value: { name: "iron_pickaxe", count: 1 } } },
            ],
          }),
          readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => {
            for (const p of positions) {
              if (!Number.isInteger(p.x) || !Number.isInteger(p.y) || !Number.isInteger(p.z)) {
                throw new TypeError("readBlocks positions must be integer block coordinates");
              }
            }
            return {
              onlineState: "online",
              capturedAt: 1000,
              sourceEpoch: 1,
              environmentRevision: "rev-1",
              worldIdentity: "w",
              dimension: "overworld",
              facts: positions.map((p) => {
                const key = `${p.x},${p.y},${p.z}`;
                const isSelf = p.x === 0 && p.z === 0 && (p.y === 40 || p.y === 41);
                const blockName =
                  p.y <= 39
                    ? "stone"
                    : isSelf || mined.has(key)
                      ? "air"
                      : "stone";
                return { position: p, status: "observed", block: blockName, stateId: blockName === "air" ? 0 : 1, diggable: blockName !== "air", properties: null, origin: "local_sensor", method: "bot.blockAt", observedAt: 1000 };
              }),
            };
          },
          actions: {
            mineCell: async (req: { position: { x: number; y: number; z: number } }) => {
              mined.add(`${req.position.x},${req.position.y},${req.position.z}`);
              return {
                actionId: `mine-${mined.size}`,
                actionType: "mine_cell",
                status: "completed",
                sdkOutcome: "returned",
                observedOutcome: "confirmed",
                stopReason: null,
                expectedEffects: [],
                observedEffects: [],
                effectsKnown: true,
                attribution: "exact_target_effect",
                evidenceRefs: [],
                resourceChanges: [],
                summary: "mined",
              } as never;
            },
            walkWaypoints: async (req: { waypoints: readonly { x: number; y: number; z: number }[] }) => {
              const last = req.waypoints[req.waypoints.length - 1];
              if (last) pos = { ...last };
              return {
                actionId: "walk-1",
                actionType: "walk_waypoints",
                status: "completed",
                sdkOutcome: "returned",
                observedOutcome: "confirmed",
                stopReason: null,
                expectedEffects: [],
                observedEffects: [],
                effectsKnown: true,
                attribution: "exact_target_effect",
                evidenceRefs: [],
                resourceChanges: [],
                summary: "moved",
              } as never;
            },
          },
        } as never,
      });

      const res = await caps.excavate({
        direction,
        mode: "tunnel",
        length: 2,
        authorization: { edit: true, maxActions: 12 },
      });
      assert.equal(res.status, "completed", `${direction}: ${res.summary}`);
      assert.ok(mined.size >= 1, `${direction}: expected at least 1 block mined`);
    });
  }
});
