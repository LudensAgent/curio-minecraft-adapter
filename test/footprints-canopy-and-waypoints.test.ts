import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
  createMinecraftFootprintLedger,
  formatVisitedExtentSummary,
  isSealedVerticalStep,
  queryDeepestFootprints,
  resolveConnectedShaftWaypoints,
  resolveConnectedSurfaceExit,
  summarizeVisitedExtent,
  type BlockReadSeam,
  type MinecraftFootprintFact,
} from "../src/spatial/footprints.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";

test("retains and reloads each same-bucket extremum with its own visit provenance", () => {
  const dir = mkdtempSync(join(tmpdir(), "ludens-footprint-extrema-"));
  const config = {
    filePath: join(dir, "visited-footprints.json"),
    staleAfterMs: 5_000,
    worldIdentity: "world",
    worldGeneration: "generation",
    persistThrottleMs: 1_000,
  };
  try {
    writeFileSync(config.filePath, JSON.stringify({
      version: 1,
      worldIdentity: "world",
      worldGeneration: "generation",
      buckets: [
        { dimension: "overworld", x: 0, y: 68, z: 2, visitedAt: 800 },
        { dimension: "overworld", x: 1, y: 68, z: 2, visitedAt: 1_000 },
        { dimension: "overworld", x: 2, y: 68, z: 2, visitedAt: 900 },
      ],
    }));
    const ledger = createMinecraftFootprintLedger(config);
    const records = [
      { label: "visit higher stance", position: { x: 3, y: 71, z: 2 }, time: 6_000, recorded: true },
      { label: "ignore interior", position: { x: 3, y: 70, z: 2 }, time: 6_100, recorded: false },
      { label: "throttle duplicate high", position: { x: 3, y: 71, z: 2 }, time: 6_200, recorded: false },
      { label: "refresh high at equal elevation", position: { x: 2, y: 71, z: 2 }, time: 6_300, recorded: true },
    ];
    for (const { label, position, time, recorded } of records) {
      assert.equal(ledger.record("overworld", position, time), recorded, label);
    }
    const expected = [
      {
        dimension: "overworld", position: { x: 1, y: 68, z: 2 },
        visitedAt: 1_000, stale: true, fromPriorSession: true,
      },
      {
        dimension: "overworld", position: { x: 2, y: 71, z: 2 },
        visitedAt: 6_300, stale: false, fromPriorSession: false,
      },
    ];
    assert.deepEqual(ledger.readAll(6_300), expected);
    ledger.flush();

    const reloaded = createMinecraftFootprintLedger(config);
    assert.deepEqual(reloaded.readAll(6_300), [
      expected[0], { ...expected[1], stale: true, fromPriorSession: true },
    ]);
    assert.equal(reloaded.record("overworld", { x: 2, y: 71, z: 2 }, 6_400), true);
    assert.deepEqual(reloaded.readAll(6_400), [expected[0], { ...expected[1], visitedAt: 6_400 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("applies the 8192-bucket LRU ledger limit and restores both stances of the last bucket", () => {
  const dir = mkdtempSync(join(tmpdir(), "ludens-footprint-cap-"));
  const config = {
    filePath: join(dir, "visited-footprints.json"),
    staleAfterMs: 5_000,
    worldIdentity: "world",
    worldGeneration: "generation",
  };
  try {
    const ledger = createMinecraftFootprintLedger(config);
    for (let index = 0; index < 8_192; index += 1) {
      assert.equal(ledger.record("overworld", { x: index * 4, y: 68, z: 0 }, 1_000 + index), true);
    }
    // Revisiting bucket x=0 refreshes its LRU recency; bucket x=4 is now least-recently-used.
    assert.equal(ledger.record("overworld", { x: 0, y: 71, z: 0 }, 10_100), true);
    assert.equal(ledger.record("overworld", { x: 32_764, y: 71, z: 0 }, 10_200), true);
    ledger.flush();

    const reloaded = createMinecraftFootprintLedger(config);
    assert.equal(reloaded.readAll(10_200).length, 8_194);
    assert.deepEqual(reloaded.readAll(10_200).slice(-2).map(({ position }) => position), [
      { x: 32_764, y: 68, z: 0 }, { x: 32_764, y: 71, z: 0 },
    ]);
    assert.equal(reloaded.record("overworld", { x: 32_768, y: 68, z: 0 }, 10_300), true);
    const retained = reloaded.readAll(10_300);
    assert.equal(retained.length, 8_194);
    assert.ok(retained.some(({ position }) => position.x === 0), "revisited bucket x=0 must be retained by LRU");
    assert.ok(retained.every(({ position }) => position.x !== 4), "least-recently-used bucket x=4 must be evicted");
    reloaded.flush();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const position = (x: number, y: number, z: number) => ({ x, y, z });
const visit = (x: number, y: number, z: number, visitedAt = 2): MinecraftFootprintFact => ({
  dimension: "overworld",
  position: position(x, y, z),
  visitedAt,
  stale: false,
  fromPriorSession: false,
});
const anchor = position(40, 72, 40);
const ground = [visit(40, 72, 40, 1), visit(-4, 72, -4), visit(-4, 72, 0), visit(0, 72, -4)];
const shaftRun = (bottom: number, top: number, x = 0, z = 0) =>
  Array.from({ length: (top - bottom) / 2 + 1 }, (_, index) => visit(x, bottom + index * 2, z));
const shaft = (bottom: number, topX = 0) => [
  ...shaftRun(bottom, 66), visit(topX, 68, 0), visit(topX, 70, 0),
];

test("shaft landmarks require small vertical steps between observed bucket boundaries", (t) => {
  const staircase = Array.from({ length: 35 }, (_, index) => visit(index - 34, index + 20, 0));
  const column = staircase.map(({ position: { y } }) => visit(0, y, 0));
  const cases = [
    { name: "continuous diagonal staircase", stances: staircase, connected: true },
    { name: "staircase sampled once per four-block bucket",
      stances: Array.from({ length: 9 }, (_, index) => visit(index - 8, 20 + index * 4, 0)), connected: true },
    ...[5, 6, 7].map((gap) => ({
      name: `${gap}-block drop within the seven-meter step radius`,
      stances: column.filter(({ position: { y } }) => y <= 40 || y >= 40 + gap),
      connected: false,
    })),
    { name: "cliff plunge across empty vertical buckets",
      stances: [visit(0, 20, 0), visit(0, 54, 0)], connected: false },
  ];
  for (const { name, stances, connected } of cases) {
    for (const readBlocks of [undefined, (positions: Parameters<BlockReadSeam>[0]) => ({
      facts: positions.map(() => ({ status: "unloaded", block: null })),
    })]) {
      const extent = summarizeVisitedExtent(stances, {
        dimension: "overworld", anchor: position(0, 54, 0), readBlocks,
      });
      assert.equal(extent?.deepest.position.y, 20, name);
      assert.equal(extent?.deepestEntry !== undefined || extent?.connectedShaft !== undefined, connected, name);
    }
  }
});

test("a continuous visited staircase keeps its deep endpoint in range through its nearby mouth", () => {
  const stairs = Array.from({ length: 72 }, (_, index) => visit(index, 72 - index, 0));
  const offRoute = visit(80, -10, 80);
  const result = queryDeepestFootprints([...stairs, offRoute], {
    dimension: "overworld",
    center: position(0.5, 79, 0.5),
    maxHorizontalDistance: 64,
    limit: 3,
  });
  assert.deepEqual(result.points[0]?.position, position(71, 1, 0));
  assert.equal(result.points[0]?.horizontalDistance, 71);
  assert.deepEqual(result.points[0]?.upperEntry?.position, position(0, 72, 0));
  assert.ok(result.points.every(({ position }) => position.x !== 80));
});

test("reports connected ground collars beneath roofs and scattered canopies", async (t) => {
  const reference = { ...anchor, y: 78 };
  const shaftVisits = shaft(48, 1);
  const canopy = [visit(4, 76, 0), visit(0, 84, 4), visit(-4, 92, 4)];
  const readLeaves: BlockReadSeam = (positions) => ({
    facts: positions.map(({ x, y, z }) => ({
      status: "observed",
      block: canopy.some((p) => p.position.x === x && p.position.y - 1 === y && p.position.z === z)
        ? "birch_leaves"
        : [...ground, visit(0, 72, 0), visit(1, 68, 0)].some((p) =>
            p.position.x === x && p.position.y - 1 === y && p.position.z === z)
          ? "stone"
          : "air",
    })),
  });
  const readPartialCanopy: BlockReadSeam = (positions) => ({
    facts: positions.map(({ x, y, z }) => x === 4 && z === 0 && y >= 72 && y <= 74
      ? { status: "observed", block: y === 72 ? "ladder" : "air" }
      : { status: "unloaded", block: null }),
  });
  const unloaded: BlockReadSeam = (positions) => ({
    facts: positions.map(() => ({ status: "unloaded", block: null })),
  });
  const cases = [
    { label: "observed foliage", extra: [...canopy, visit(0, 72, 0)], readBlocks: readLeaves, y: 72 },
    { label: "unknown foliage above continuous ground", extra: [...canopy, visit(0, 72, 0)], readBlocks: unloaded, y: 72 },
    {
      label: "unknown canopy directly connected alongside the ground mouth",
      extra: [...canopy, visit(4, 73, 0), visit(0, 72, 0)], readBlocks: readPartialCanopy, y: 72,
    },
    { label: "roof shares ground mouth's bucket", extra: [visit(0, 72, 0), visit(1, 75, 0)], y: 72 },
    {
      label: "stair top shares underground step's bucket",
      extra: [visit(0, 71, 0)],
      peers: [ground[0]!, visit(-4, 71, -4), visit(-4, 71, 0), visit(0, 71, -4)],
      y: 71,
    },
  ];
  for (const { label, extra, peers = ground, readBlocks, y } of cases) {
    await t.test(label, () => {
      const entries = [...peers, ...shaftVisits, ...extra];
      assert.deepEqual(summarizeVisitedExtent(entries, {
        dimension: "overworld", anchor: reference, readBlocks,
      })?.deepestEntry, {
        position: position(0, y, 0),
        horizontalDistance: 57,
      });
      assert.deepEqual(resolveConnectedSurfaceExit(entries, {
        dimension: "overworld", currentPosition: position(0, 48, 0), anchor: reference, readBlocks,
      })?.position, position(0, y, 0));
    });
  }
});

test("retains buried-mouth rejection under a continuous higher plateau", () => {
  const lower = [...ground.slice(1), visit(0, 72, 0)];
  const upper = [visit(-4, 80, -4), visit(-4, 80, 0), visit(0, 80, -4), visit(0, 80, 0)];
  const entries = [ground[0]!, ...shaft(48), ...lower, ...upper];
  assert.equal(summarizeVisitedExtent(entries, { dimension: "overworld", anchor })?.deepestEntry, undefined);
  assert.equal(resolveConnectedSurfaceExit(entries, {
    dimension: "overworld", currentPosition: position(0, 48, 0), anchor,
  }), null);
});

test("requires a direct visited step to select the lower mouth within a bucket", async (t) => {
  const origin = visit(40, 79, 40, 1);
  const lower = visit(3, 72, 3);
  const higher = visit(0, 74, 0);
  const climb = [...shaftRun(48, 70, -4), visit(-4, 71, 0)];
  const entries = [origin, ...ground.slice(1), ...climb, lower, higher];
  for (const [label, extra, expected] of [
    ["only the higher stance is within seven blocks", [], higher.position],
    ["a second branch reaches the lower stance", [visit(1, 69, 4)], lower.position],
  ] as const) {
    await t.test(label, () => {
      const extent = summarizeVisitedExtent([...entries, ...extra], { dimension: "overworld" });
      assert.deepEqual(extent?.deepestEntry?.position, expected);
    });
  }
});

test("excludes fully observed unsuitable mouths and keeps probing bounded", async (t) => {
  const reference = { ...anchor, y: 78 };
  const entries = [visit(reference.x, reference.y, reference.z, 1), ...shaft(48, 1), visit(0, 72, 0),
    ...Array.from({ length: 34 }, (_, index) => visit(100 + 4 * index, 77, 0)),
    visit(100, 78, 0)];
  for (const [label, floor, feet, head, found] of [
    ["dry", "stone", "air", "air", true],
    ["leaves", "oak_leaves", "air", "air", false],
    ["wet feet", "stone", "water", "air", false],
    ["wet head", "stone", "air", "lava", false],
    ["wet support", "water", "air", "air", false],
    ["missing support", "air", "air", "air", false],
    ["sealed feet", "stone", "stone", "air", false],
    ["sealed head", "stone", "air", "stone", false],
  ] as const) {
    await t.test(label, () => {
      const probed = new Set<string>();
      const readBlocks: BlockReadSeam = (positions) => {
        assert.ok(positions.length <= 32);
        return { facts: positions.map(({ x, y, z }) => {
          const key = `${x},${y},${z}`;
          assert.ok(!probed.has(key), `repeated probe ${key}`);
          probed.add(key);
          if (x !== 0 || z !== 0) return { status: "unloaded", block: null };
          const block = ({ 71: floor, 72: feet, 73: head } as Record<number, string>)[y] ?? "air";
          return { status: "observed", block };
        }) };
      };
      const result = summarizeVisitedExtent(entries, { dimension: "overworld", anchor: reference, readBlocks });
      assert.deepEqual(result?.deepestEntry?.position, found ? position(0, 72, 0) : undefined);
      assert.ok(probed.size > 32);
    });
  }
});

test("reports descending intermediate visits from the selected shaft chain", async (t) => {
  const reference = { ...anchor, y: 78 };
  const mouth = visit(0, 72, 0);
  for (const [label, bottom, expected] of [
    ["shallow", 48, undefined],
    ["no stance far enough from both ends", 40, undefined],
    ["one waypoint", 28, [position(0, 48, 0)]],
    ["three waypoints", -48, [position(0, 48, 0), position(0, 24, 0), position(0, 0, 0)]],
  ] as const) {
    await t.test(label, () => {
      const entries = [...ground, ...shaft(bottom), mouth, visit(4, 48, 4, 100)];
      const extent = summarizeVisitedExtent(entries, { dimension: "overworld", anchor: reference });
      assert.ok(extent?.deepestEntry);
      assert.deepEqual(extent.deepestEntry.waypoints, expected);
      const res = queryDeepestFootprints(entries, {
        dimension: "overworld", center: reference, limit: 1, maxHorizontalDistance: 64,
      });
      assert.deepEqual(res.points[0]?.upperEntry?.waypoints, expected);
      const summary = formatVisitedExtentSummary(extent);
      if (expected === undefined) assert.doesNotMatch(summary, / via @/);
      else assert.match(summary, /entry @\(0,72,0\) 57m via @\(0,48,0\)/);
    });
  }
});

test("observed separating walls disconnect parallel shafts", async (t) => {
  for (const [gap, obstruction, connected] of [
    [4, "sealed", false],
    [5, "sealed", false],
    [4, "air gap", true],
    [5, "unloaded", true],
    [4, "no reader", true],
  ] as const) {
    await t.test(`${gap} blocks apart, ${obstruction}`, () => {
      const mouth = visit(0, 72, 0);
      const deep = position(gap, 24, 0);
      const entries = [
        mouth,
        ...shaft(40, 1),
        ...shaftRun(24, 64, gap),
      ];
      const compare = (check: (readBlocks?: BlockReadSeam) => void) => {
        const probed = new Set<string>();
        check(obstruction === "no reader" ? undefined : (positions) => {
          assert.ok(positions.length <= 32);
          return { facts: positions.map(({ x, y, z }) => {
            const key = `${x},${y},${z}`;
            assert.ok(!probed.has(key), `repeated probe ${key}`);
            probed.add(key);
            if (x === 2 && obstruction === "unloaded") return { status: "unloaded", block: null };
            const wall = x === 2 && (obstruction === "sealed" || y % 4 !== 0);
            return { status: "observed", block: wall || (x === 0 && y === 71) ? "stone" : "air" };
          }) };
        });
      };
      const options = { dimension: "overworld", anchor: mouth.position };
      const expectedMouth = obstruction === "no reader" ? position(0, 66, 0) : mouth.position;
      compare((readBlocks) => {
        assert.deepEqual(summarizeVisitedExtent(entries, { ...options, readBlocks })?.deepestEntry?.position,
          connected ? expectedMouth : undefined);
      });
      compare((readBlocks) => {
        assert.deepEqual(resolveConnectedSurfaceExit(entries, { ...options, currentPosition: deep, readBlocks })?.position,
          connected ? expectedMouth : undefined);
      });
      compare((readBlocks) => {
        const surface = { x: -5.5, y: 72, z: 0.5 };
        const bottom = { x: gap + 0.5, y: 24, z: 0.5 };
        assert.equal(resolveConnectedShaftWaypoints(entries, {
          ...options, from: surface, to: bottom, readBlocks,
        }).length > 0, connected);
      });
    });
  }
});

test("a solid cap disconnects vertically aligned shaft stances", async (t) => {
  const entries = [ground[0]!, ...shaftRun(32, 56)];
  const from = position(0.5, 56, 0.5);
  const to = position(0.5, 32, 0.5);
  for (const [cap, expected] of [
    ["air", [position(0.5, 48, 0.5), position(0.5, 40, 0.5)]],
    ["stone", []],
  ] as const) {
    await t.test(cap, () => {
      const readBlocks: BlockReadSeam = (positions) => ({
        facts: positions.map(({ x, y, z }) => ({
          status: "observed", block: x === 0 && y === 46 && z === 0 ? cap : "air",
        })),
      });
      assert.deepEqual(resolveConnectedShaftWaypoints(entries, {
        dimension: "overworld", from, to, maxVerticalStep: 8, readBlocks,
      }), expected);
    });
  }
});

test("shaft waypoints connect standing-height slab endpoints in both directions", async (t) => {
  const entries = [
    ground[0]!, visit(0, 65, 0), ...shaftRun(44, 62, 2), visit(0, 41, 0),
  ];
  const shallow = position(0.5, 64.5, 0.5);
  const deep = position(0.5, 40.5, 0.5);
  const readBlocks: BlockReadSeam = (positions) => ({
    facts: positions.map(({ x, y }) => ({
      status: "observed", block: x === 0 && (y === 64 || y === 40) ? "stone_slab" : "air",
    })),
  });
  const upper = position(2.5, 54, 0.5);
  const lower = position(2.5, 44, 0.5);
  for (const [label, from, to, expected] of [
    ["descend", shallow, deep, [upper, lower]],
    ["ascend", deep, shallow, [lower, upper]],
  ] as const) {
    await t.test(label, () => {
      assert.deepEqual(resolveConnectedShaftWaypoints(entries, {
        dimension: "overworld", from, to, maxVerticalStep: 12, readBlocks,
      }), expected);
    });
  }
});

test("connected shaft waypoints follow a turning stair in both directions", async (t) => {
  const entries = Array.from({ length: 48 }, (_, i) =>
    visit(Math.min(i, 24), 71 - i, Math.max(0, i - 24), i + 1)
  );
  const mouth = { x: 0.5, y: 71, z: 0.5 };
  const surface = { x: -5.5, y: 71, z: 0.5 };
  const bottom = { x: 24.5, y: 24, z: 23.5 };
  const midShaft = { x: 12.5, y: 59, z: 0.5 };
  const air = new Set(entries.flatMap(({ position: { x, y, z } }) =>
    [y, y + 1, y + 2].map((height) => `${x},${height},${z}`)
  ));
  const readBlocks: BlockReadSeam = (positions) => ({
    facts: positions.map(({ x, y, z }) => ({
      status: "observed",
      block: air.has(`${x},${y},${z}`) ? "air" : "stone",
    })),
  });
  for (const [label, from, to, crossesCollar] of [
    ["descend", surface, bottom, true],
    ["ascend", bottom, surface, true],
    ["start underground", midShaft, bottom, false],
    ["stop underground", bottom, midShaft, false],
  ] as const) {
    await t.test(label, () => {
      const waypoints = resolveConnectedShaftWaypoints(entries, {
        dimension: "overworld", from, to, maxVerticalStep: 12, readBlocks,
      });
      assert.ok(waypoints.length >= 2, JSON.stringify(waypoints));
      assert.equal(waypoints.some((point) => point.y === mouth.y), crossesCollar, JSON.stringify(waypoints));
      if (crossesCollar) {
        assert.deepEqual(to.y < from.y ? waypoints[0] : waypoints.at(-1), mouth);
      }
      for (const [index, point] of waypoints.entries()) {
        assert.ok(entries.some(({ position: { x, y, z } }) =>
          point.x === x + 0.5 && point.y === y && point.z === z + 0.5
        ), JSON.stringify(point));
        const previous = waypoints[index - 1] ?? from;
        assert.ok(Math.sign(from.y - to.y) * (previous.y - point.y) >= 0);
        assert.ok(Math.abs(previous.y - point.y) <= 12, JSON.stringify(waypoints));
      }
    });
  }
  for (const block of ["air", "water"]) {
    await t.test(`skips a relay above ${block}`, () => {
      const readEdited: BlockReadSeam = (positions) => {
        const { facts } = readBlocks(positions);
        return { facts: facts.map((fact, i) => {
          const { x, y, z } = positions[i]!;
          const edited = (x === 24 && y === 46 && z === 0) ||
            (x === 24 && y === 42 && z === 4) || (x === 24 && y === 23 && z === 23);
          return edited
            ? { status: "observed", block }
            : fact;
        }) };
      };
      const waypoints = resolveConnectedShaftWaypoints(entries, {
        dimension: "overworld", from: surface, to: bottom, maxVerticalStep: 12, readBlocks: readEdited,
      });
      assert.deepEqual(waypoints[0], mouth);
      assert.ok(waypoints.some(({ y }) => y === 59), JSON.stringify(waypoints));
      assert.ok(waypoints.every(({ y }) => y !== 60 && y !== 47), JSON.stringify(waypoints));
      const extent = summarizeVisitedExtent(entries, {
        dimension: "overworld", anchor: entries[0]!.position, readBlocks: readEdited,
      });
      assert.deepEqual(extent?.deepest.position, { x: 24, y: 24, z: 23 });
      assert.deepEqual(extent?.connectedShaft?.deepest.position, { x: 24, y: 25, z: 22 });
      const entry = extent?.deepestEntry;
      assert.deepEqual(entry?.position, { x: 4, y: 67, z: 0 });
      assert.ok(entry?.waypoints?.some(({ y }) => y === 40), JSON.stringify(entry));
      assert.ok(entry?.waypoints?.every(({ y }) => y !== 43), JSON.stringify(entry));
    });
  }
});

test("spatial.query deepest includes waypoints for a mouth verified by live reads", async () => {
  const footprints = [...ground, ...shaft(-48, 1), visit(0, 72, 0)];
  const body = createCapabilityBody({
    position: position(40.5, 78, 40.5),
    blockAt: (x, y, z) => x === 0 && z === 0 && (y === 71 || y === -49) ? "stone" : "air",
  });
  const capabilities = createMinecraftCapabilities({
    body: { ...body, readFootprints: () => footprints },
    worldGeneration: "generation",
  });
  const result = await capabilities.querySpatial({ mode: "deepest", limit: 1 });
  assert.equal(result.status, "completed");
  assert.match(result.summary, /entry=@\(0,72,0\)\(56\.6m\) via @\(0,48,0\), @\(0,24,0\), @\(0,0,0\) \[dry_solid\]/);
});

test("searchAnchors returns read-only shaft landmarks for English and CJK queries", async (t) => {
  const { contextFor, createSpatialHarness } = await import("./fixtures/spatial-fixtures.ts");
  const deepest = { ...visit(0, -48, 0, 17), stale: true, fromPriorSession: true };
  const entries = [visit(40, 78, 40, 1), ...ground.slice(1), ...shaft(-46), deepest, visit(0, 72, 0)];
  let footprintReads = 0;
  const overrides = {
    sessionId: "shaft-landmarks",
    readFootprints: () => {
      footprintReads += 1;
      return entries;
    },
  };
  const harness = await createSpatialHarness(overrides);
  try {
    await harness.memory.initialize();
    for (const [query, expectedIds] of [
      ["deepest 竖井 矿道 走廊", ["shaft_entry", "shaft_waypoint:0", "shaft_waypoint:1", "shaft_deepest"]],
      ["基地旁竖井入口", ["shaft_entry", "shaft_waypoint:0", "shaft_waypoint:1", "shaft_deepest"]],
      ["staircase", ["shaft_entry", "shaft_waypoint:0", "shaft_waypoint:1", "shaft_deepest"]],
      ["furnace", []],
    ] as const) {
      await t.test(query, async () => {
        const context = contextFor(harness.memory);
        const result = await harness.memory.searchAnchors({ scope: context.spatialScope, query }, context);
        const expected = expectedIds.map((id) => {
          const [kind, index] = id.split(":");
          return `footprint:${kind}:overworld${index === undefined ? "" : `:${index}`}`;
        });
        assert.deepEqual(result.anchors.map(({ id }) => id).sort(), [...expected].sort());
        if (expected.length === 0) return;
        const landmarks = expected.map((id) => result.anchors.find((anchor) => anchor.id === id));
        assert.deepEqual(landmarks.map((anchor) => anchor?.coordinates), [
          [0, 72, 0], [0, 48, 0], [0, 24, 0], [0, -48, 0],
        ]);
        for (const fact of result.anchors) {
          assert.equal(fact.category, "place", fact.id);
          assert.equal(fact.observedAt, 17, fact.id);
          assert.equal(fact.stale, true, fact.id);
        }
        assert.match(landmarks[0]?.note ?? "", /connected shaft mouth to deepest y=-48 via @\(0,48,0\)/);
      });
    }
    assert.equal(footprintReads, 3);
    assert.equal(harness.memory.readSummary("overworld").stationsAndPlaces, 0);
  } finally {
    await harness.dispose();
  }
});

test("searchAnchors excludes unsuitable mouths from resident voxel evidence", async () => {
  const { blockObservation, contextFor, createSpatialHarness, snapshotOf } =
    await import("./fixtures/spatial-fixtures.ts");
  const footprints = [visit(40, 78, 40, 1), ...shaft(48, 1), visit(0, 72, 0)];
  const overrides = {
    sessionId: "shaft-voxel-evidence",
    readFootprints: () => footprints,
  };
  const harness = await createSpatialHarness(overrides);
  try {
    await harness.memory.initialize();
    const search = () => {
      const context = contextFor(harness.memory);
      return harness.memory.searchAnchors({ scope: context.spatialScope, query: "shaft" }, context);
    };
    assert.ok((await search()).anchors.some(({ label }) => label === "visited_shaft_entry"));
    const shaftWaypoints = () => harness.memory.resolveShaftWaypoints({
      dim: "overworld",
      from: { x: -5.5, y: 72, z: 0.5 },
      to: { x: 0.5, y: 48, z: 0.5 },
      maxVerticalStep: 8,
    });
    assert.deepEqual(shaftWaypoints()[0], { x: 0.5, y: 72, z: 0.5 });

    const blocks = [
      [67, "ladder"], [68, "air"], [69, "air"],
      [71, "oak_leaves"], [72, "air"], [73, "air"],
    ] as const;
    const report = await harness.memory.ingestSnapshot(
      snapshotOf(blocks.map(([y, block]) => blockObservation(position(0, y, 0), block)))
    );
    assert.equal(report.accepted, blocks.length);
    assert.deepEqual((await search()).anchors, []);
    assert.deepEqual(shaftWaypoints(), []);
  } finally {
    await harness.dispose();
  }
});

test("spatial memory resolves underground shaft relays through namespaced voxel evidence", async (t) => {
  const { blockStateObservation, NAVIGATION_NOW } = await import("./fixtures/navigation-fixtures.ts");
  const { createSpatialHarness, snapshotOf } = await import("./fixtures/spatial-fixtures.ts");
  const footprints = [
    ground[0]!, ...shaftRun(48, 56), ...shaftRun(32, 46, 4),
  ];
  const overrides = { sessionId: "underground-shaft-voxels", readFootprints: () => footprints };
  const harness = await createSpatialHarness(overrides);
  t.after(() => harness.dispose());
  await harness.memory.initialize();

  const from = position(0.5, 56, 0.5);
  const to = position(4.5, 32, 0.5);
  const waypoints = [position(0.5, 48, 0.5), position(4.5, 40, 0.5)];
  for (const [index, [label, wall, stance, expected]] of ([
    ["observed air and unobserved stances", "minecraft:air", null, waypoints],
    ["observed stone wall", "minecraft:stone", null, []],
    ["flooded relay headroom", "minecraft:air", "minecraft:water", []],
    ["observed air in the reopened relay", "minecraft:air", "minecraft:air", waypoints],
  ] as const).entries()) {
    const observedAt = NAVIGATION_NOW + index;
    const blocks = [45, 46, 47, 48, 49, 50].map((y) =>
      blockStateObservation(position(2, y, 0), wall, {}, { observedAt })
    );
    if (stance !== null) {
      blocks.push(blockStateObservation(position(4, 45, 0), stance, {}, { observedAt }));
    }
    const report = await harness.memory.ingestSnapshot(snapshotOf(blocks, { capturedAt: observedAt }));
    assert.equal(report.accepted, blocks.length, label);
    assert.deepEqual(
      harness.memory.resolveShaftWaypoints({ dim: "overworld", from, to, maxVerticalStep: 8 }),
      expected,
      label
    );
  }
});

test("resolves surface collar and connected shaft fallback when oldest visit is underground and global deepest is disconnected", () => {
  const surface = [
    visit(76, 67, -242, 50),
    visit(72, 66, -242, 51),
    visit(68, 66, -242, 52),
    visit(64, 65, -242, 53),
    visit(60, 65, -240, 54),
    visit(64, 65, -236, 55),
    visit(56, 65, -240, 56),
    visit(60, 65, -244, 57),
  ];
  const connectedShaft = [...shaftRun(41, 61, 60, -240), visit(60, 62, -240)]
    .map((fact) => ({ ...fact, visitedAt: 60 }));
  // Oldest retained visit is underground after rolling eviction, and global deepest is disconnected.
  const entries = [
    visit(-71, -54, 27, 1),
    visit(-125, -61, -180, 2),
    ...surface,
    ...connectedShaft,
  ];
  const extent = summarizeVisitedExtent(entries, {
    dimension: "overworld",
    shaftProximity: position(76, 67, -242),
  });
  assert.ok(extent !== null);
  assert.deepEqual(extent.deepest.position, position(-125, -61, -180));
  assert.equal(extent.deepestEntry, undefined);
  assert.deepEqual(extent.connectedShaft?.deepest.position, position(60, 41, -240));
  assert.deepEqual(extent.connectedShaft?.entry.position, position(60, 62, -240));
  assert.equal(extent.connectedShaft?.entry.horizontalDistance, 16);

  const exit = resolveConnectedSurfaceExit(entries, {
    dimension: "overworld",
    currentPosition: position(60, 41, -240),
  });
  assert.deepEqual(exit?.position, position(60, 62, -240));

  const relays = resolveConnectedShaftWaypoints(entries, {
    dimension: "overworld",
    from: { x: 60.5, y: 41, z: -240.5 },
    to: { x: 76.5, y: 67, z: -242.5 },
    maxVerticalStep: 12,
  });
  assert.ok(relays.length > 0, "expected shaft relay waypoints even when oldest visit is underground");

  // Descending from the surface collar with collarDescentStep=6 inserts a shallow throat waypoint
  // (~4-6 blocks below the mouth) before stepping deeper at maxVerticalStep=14.
  const descentRelays = resolveConnectedShaftWaypoints(entries, {
    dimension: "overworld",
    from: { x: 60.5, y: 65, z: -240.5 },
    to: { x: 60.5, y: 41, z: -240.5 },
    maxVerticalStep: 14,
    collarDescentStep: 6,
  });
  assert.ok(descentRelays.length >= 2, `expected shallow throat + deep relay, got ${JSON.stringify(descentRelays)}`);
  assert.ok(
    65 - descentRelays[0]!.y <= 6 && 65 - descentRelays[0]!.y >= 4,
    `first descent relay should be in the shallow shaft throat, got y=${descentRelays[0]!.y}`
  );
  assert.ok(
    descentRelays[0]!.y - descentRelays[1]!.y > 6 && descentRelays[0]!.y - descentRelays[1]!.y <= 14,
    `subsequent descent relay should resume maxVerticalStep, got ${JSON.stringify(descentRelays)}`
  );
});

test("prefers fewest-hop real staircase mouth over horizontally closer surface-leaked point overhead", () => {
  // Diagonal staircase ascending east from (45,40,-244) to its real mouth at (63,63,-243).
  const stair = [
    visit(46, 40, -244, 10),
    visit(48, 42, -244, 10),
    visit(50, 44, -244, 11),
    visit(52, 46, -244, 11),
    visit(54, 48, -244, 12),
    visit(56, 50, -244, 12),
    visit(58, 52, -244, 13),
    visit(59, 54, -244, 13),
    visit(60, 56, -244, 14),
    visit(61, 58, -244, 14),
    visit(62, 60, -244, 15),
    visit(63, 63, -243, 16),
  ];
  // Adjacent taller hill/canopy columns push localTop to 70 around (58,64,-244),
  // so BFS could otherwise leak west across the surface back over (45,40,-244)
  // to reach (45,65,-244) at horizontalDistance=0 but strictly more hops.
  const surfaceLeak = [
    visit(58, 64, -244, 20),
    visit(58, 70, -248, 21),
    visit(54, 70, -248, 22),
    visit(54, 64, -244, 23),
    visit(50, 64, -244, 24),
    visit(50, 70, -248, 25),
    visit(46, 65, -244, 26),
  ];
  const entries = [visit(80, 65, -244, 1), ...stair, ...surfaceLeak];

  const exit = resolveConnectedSurfaceExit(entries, {
    dimension: "overworld",
    currentPosition: position(46, 40, -244),
  });
  assert.deepEqual(exit?.position, position(63, 63, -243));
  assert.equal(exit?.bearing, "E");
  assert.equal(exit?.horizontalDistance, 17);

  const extent = summarizeVisitedExtent(entries, {
    dimension: "overworld",
    shaftProximity: position(46, 40, -244),
  });
  assert.ok(extent !== null);
  assert.deepEqual(extent.deepestEntry?.position, position(63, 63, -243));
});

test("resolveConnectedShaftWaypoints routes via open alternate staircase when closer shaft is sealed by a block", async (t) => {
  // Old shaft: closer to camp (-28,70,182), runs along z=192 from (-18,69,192) down to (-36,51,192).
  // Matches live 18:19 geometry: the upper stance at x=-35 stands at (-35,53,192) on top of the
  // cobblestone seal (-35,52,192), while the tunnel ceiling at (-36,54,192) blocks any 2-block drop.
  const oldShaft = Array.from({ length: 19 }, (_, i) => {
    const x = -18 - i;
    const y = 69 - i;
    return visit(x, x === -35 ? 53 : y, 192, 10 + i);
  });
  // Horizontal link along x=-36, y=51 from z=192 to z=201.
  const bottomLink = Array.from({ length: 9 }, (_, i) => visit(-36, 51, 193 + i, 30 + i));
  // Open alternate staircase dug later (separate bucket column at z=201..220): rises south along x=-36.
  const altStair = Array.from({ length: 19 }, (_, i) => visit(-36, 52 + i, 202 + i, 50 + i));
  const surfaceCamp = [visit(-28, 70, 182, 1), visit(-17, 70, 192, 2), visit(-36, 70, 220, 70)];
  const entries = [...surfaceCamp, ...oldShaft, ...bottomLink, ...altStair];

  const air = new Set(entries.flatMap(({ position: { x, y, z } }) =>
    [y, y + 1, y + 2].map((height) => `${x},${height},${z}`)
  ));
  air.add("-35,52,192");
  const makeReader = (sealed: boolean): BlockReadSeam => (positions) => ({
    facts: positions.map(({ x, y, z }) => {
      // Agent sealed the old staircase at (-35, 52, 192) with cobblestone.
      if (sealed && x === -35 && y === 52 && z === 192) {
        return { status: "observed", block: "cobblestone" };
      }
      return {
        status: "observed",
        block: air.has(`${x},${y},${z}`) ? "air" : "stone",
      };
    }),
  });

  const cases = [
    { name: "sealed old shaft detours via open alternate staircase at x=-36", sealed: true, expectAltShaft: true },
    { name: "unsealed closer old shaft stays on z=192 staircase", sealed: false, expectAltShaft: false },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, () => {
      const waypoints = resolveConnectedShaftWaypoints(entries, {
        dimension: "overworld",
        from: { x: -25.5, y: 70, z: 185.5 },
        to: { x: -35.5, y: 51, z: 192.5 },
        maxVerticalStep: 14,
        readBlocks: makeReader(row.sealed),
      });
      assert.ok(waypoints.length >= 1, JSON.stringify(waypoints));
      const usedAltShaft = waypoints.every((w) => Math.floor(w.x) === -36);
      assert.equal(usedAltShaft, row.expectAltShaft, JSON.stringify(waypoints));
    });
  }
});

test("partially observed tunnel walls and stacked floor slabs disconnect separate corridors", async (t) => {
  // Two vertical shafts at x=0 (y=40,44..72) and x=4 (y=24,28..40) that only
  // connect horizontally at y=40 across an interior wall column at x=2 (sampleY=40).
  const step4 = (bottom: number, top: number, x: number) =>
    Array.from({ length: (top - bottom) / 4 + 1 }, (_, i) => visit(x, bottom + i * 4, 0));
  const parallelEntries = [visit(0, 72, 0), visit(1, 68, 0), ...step4(40, 64, 0), ...step4(24, 40, 4)];
  const wallCases = [
    {
      name: "wall observed only at [0,+1,+2] (below-floor buried rock unobserved)",
      slice: (dy: number) => (dy === -1 ? null : "stone"),
      connected: false,
    },
    {
      name: "wall observed only at [-1,0,+1] (above-ceiling buried rock unobserved)",
      slice: (dy: number) => (dy === 2 ? null : "stone"),
      connected: false,
    },
    {
      name: "wall observed only at [0,+1] (both floor-below and ceiling-above unobserved)",
      slice: (dy: number) => (dy === 0 || dy === 1 ? "stone" : null),
      connected: false,
    },
    {
      name: "wall observed only at [+1,+2] with zero passable cells",
      slice: (dy: number) => (dy >= 1 ? "stone" : null),
      connected: false,
    },
    {
      name: "wall observed only at [-1,0] with zero passable cells",
      slice: (dy: number) => (dy <= 0 ? "stone" : null),
      connected: false,
    },
    {
      name: "floor-and-ceiling only ([-1,+2] solid, body unobserved) stays connected",
      slice: (dy: number) => (dy === -1 || dy === 2 ? "stone" : null),
      connected: true,
    },
    {
      name: "observed 2-high open tunnel ([0,+1] air) stays connected",
      slice: (dy: number) => (dy === 0 || dy === 1 ? "air" : "stone"),
      connected: true,
    },
  ] as const;

  for (const row of wallCases) {
    await t.test(row.name, () => {
      const readBlocks: BlockReadSeam = (positions) => ({
        facts: positions.map(({ x, y }) => {
          if ((x === 0 && y === 71) || (x === 1 && y === 67)) {
            return { status: "observed", block: "stone" };
          }
          if (x !== 2) return { status: "observed", block: "air" };
          const dy = y - 40;
          if (dy < -1 || dy > 2) return { status: "observed", block: "stone" };
          const block = row.slice(dy);
          return block === null
            ? { status: "unobserved", block: null }
            : { status: "observed", block };
        }),
      });
      const extent = summarizeVisitedExtent(parallelEntries, {
        dimension: "overworld",
        anchor: position(0, 72, 0),
        readBlocks,
      });
      assert.equal(extent?.deepestEntry !== undefined, row.connected, row.name);
    });
  }

  // Stacked tunnels: lower tunnel at y=36..39, upper tunnel at y=41..42, separated by y=40 slab.
  const lowerTunnel = [visit(-7, 36, -54, 20), visit(-7, 38, -54, 21), visit(-7, 36, -56, 22)];
  const upperTunnel = [
    visit(-7, 41, -56, 10),
    visit(-7, 41, -54, 11),
    visit(-8, 41, -55, 12),
    ...Array.from({ length: 8 }, (_, i) => visit(-7 - i, 41 + i * 3, -56, 13 + i)),
  ];
  const stackedEntries = [visit(-20, 68, -56, 1), ...upperTunnel, ...lowerTunnel];
  const slabCases = [
    { name: "continuous solid horizontal slab at y=40 disconnects stacked tunnels", openAtMid: false, expectExit: false },
    { name: "stair opening at (-7,40,-55) connects lower and upper tunnels", openAtMid: true, expectExit: true },
  ] as const;

  for (const row of slabCases) {
    await t.test(row.name, () => {
      const readBlocks: BlockReadSeam = (positions) => ({
        facts: positions.map(({ x, y, z }) => {
          if (x === -14 && y === 61 && z === -56) {
            return { status: "observed", block: "stone" };
          }
          if (y === 40 && x >= -8 && x <= -7 && z >= -56 && z <= -54) {
            if (row.openAtMid && x === -7 && z === -55) {
              return { status: "observed", block: "air" };
            }
            // Buried diagonal wall column (-8, 40, -54) unobserved while y=39 & y=41 are solid.
            if (x === -8 && z === -54) {
              return { status: "unobserved", block: null };
            }
            return { status: "observed", block: "netherrack" };
          }
          if (x === -8 && z === -54 && (y === 39 || y === 41)) {
            return { status: "observed", block: "netherrack" };
          }
          return { status: "observed", block: "air" };
        }),
      });
      const exit = resolveConnectedSurfaceExit(stackedEntries, {
        dimension: "overworld",
        currentPosition: position(-7, 38, -54),
        anchor: position(-20, 68, -56),
        readBlocks,
      });
      assert.equal(exit !== null, row.expectExit, `${row.name}: got ${JSON.stringify(exit)}`);
      // Also exercise the diagonal buried-corner sandwich check directly.
      const isBlocking = (fact: ReturnType<BlockReadSeam>["facts"][number]) =>
        fact.status === "observed" && fact.block !== null && fact.block !== "air";
      assert.equal(
        isSealedVerticalStep(readBlocks, position(-7, 38, -54), position(-8, 41, -55), isBlocking),
        !row.openAtMid,
        `${row.name}: diagonal slab`
      );
    });
  }
});
