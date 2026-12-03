import assert from "node:assert/strict";
import test from "node:test";

import { summarizeVisitedDecks, type BlockReadSeam } from "../src/spatial/footprints.ts";
import { blockObservation, contextFor, createSpatialHarness, snapshotOf } from "./fixtures/spatial-fixtures.ts";

test("bilingual topology queries recall waypoints and distinct nearby visited decks", async (t) => {
  const visit = (x: number, y: number, dimension = "the_nether") => ({
    dimension, position: { x, y, z: 0 }, visitedAt: y, stale: y < 60, fromPriorSession: y < 60,
  });
  const footprints = [
    visit(0, 53), visit(4, 53), visit(8, 54), { ...visit(12, 55), visitedAt: 100 },
    visit(0, 67), visit(4, 67), visit(8, 67), visit(12, 67),
    ...[0, 4, 8].map((x) => visit(x, 78)),
    ...[164, 168, 172, 176].map((x) => visit(x, 82)),
    ...[0, 4, 8, 12].map((x) => ({ ...visit(x, 90, "overworld"), visitedAt: 200 })),
  ];
  const overrides = { readFootprints: () => footprints, sessionId: "landmark-recall" };
  const { memory, dispose } = await createSpatialHarness(overrides);
  t.after(dispose);
  await memory.initialize();
  const context = contextFor(memory, "the_nether");
  const scope = context.spatialScope;
  for (const [dim, name] of [["overworld", "elsewhere"], ["the_nether", "opal"], ["the_nether", "removed"]] as const) {
    await memory.markPlace({ action: "set", dim, name, position: { x: 2, y: 67, z: 0 }, note: "靛青" });
  }
  await memory.markPlace({ action: "remove", dim: "the_nether", name: "removed" });
  const stairLandmarks = ["nether_brick_stairs", "oak_stairs", "spawner"];
  const gate = "nether_brick_fence_gate";
  const observedLandmarks = [...stairLandmarks, gate];
  await memory.ingestSnapshot(snapshotOf(
    observedLandmarks.map((label, index) =>
      blockObservation({ x: 20 + index * 4, y: 67, z: 0 }, label)
    ),
    { dimension: "the_nether" },
  ));

  const cases = [
    { query: undefined, waypoints: true, decks: true, resources: observedLandmarks },
    ...[
      "bridge tunnel shaft entrance 桥 隧道 竖井", "tunnel bridge path safe", "桥",
      "junction", "crossings", "intersections", "forks", "岔路", "岔口", "路口", "交叉口", "平台", "楼层", "层",
    ].map((query) => ({ query, waypoints: true, decks: true, resources: [] })),
    ...["要塞", "fortress", "堡垒", "下界要塞"].map((query) =>
      ({ query, waypoints: true, decks: true, resources: observedLandmarks })),
    { query: "末地要塞", waypoints: false, decks: false, resources: ["spawner"] },
    ...["gate", "doorway", "门洞"].map((query) => ({ query, waypoints: true, decks: true, resources: [gate] })),
    { query: gate, waypoints: false, decks: false, resources: [gate] },
    { query: "corridor tunnel 隧道 走廊", waypoints: true, decks: true, resources: stairLandmarks },
    { query: "大厅 楼梯", waypoints: true, decks: true, resources: stairLandmarks },
    { query: "corridor", category: "resource", waypoints: false, decks: false, resources: stairLandmarks },
    { query: "nearest ore", waypoints: false, decks: false, resources: [] },
  ] as const;
  for (const row of cases) {
    const result = await memory.searchAnchors({
      scope, center: [0.5, 67, 0.5], query: row.query, category: "category" in row ? row.category : "all",
    }, context);
    const label = String(row.query);
    const waypoints = result.anchors.filter(({ origin }) => origin === "self_placed");
    const decks = result.anchors.filter(({ label }) => label === "visited_deck");
    const resources = result.anchors.filter(({ category }) => category === "resource");
    assert.deepEqual(waypoints.map(({ label }) => label), row.waypoints ? ["opal"] : [], label);
    assert.deepEqual(resources.map(({ label }) => label), row.resources, label);
    assert.deepEqual(decks.map(({ id, coordinates, stale, observedAt }) => [id, coordinates, stale, observedAt]), row.decks ? [
      ["footprint:deck:the_nether:0", [0, 67, 0], false, 67],
      ["footprint:deck:the_nether:1", [0, 53, 0], true, 53],
    ] : [], label);
    if (row.decks) {
      assert.match(decks[0]?.note ?? "", /y=67, 4 visited buckets, span 12x0m/, label);
      assert.match(decks[1]?.note ?? "", /y=53\.\.55, 4 visited buckets, span 12x0m.*\(12,55,0\)/, label);
    }
  }

  const centerless = await memory.searchAnchors({ scope, query: "junction", category: "place" }, context);
  assert.deepEqual(
    centerless.anchors.filter(({ label }) => label === "visited_deck")
      .sort((left, right) => left.id.localeCompare(right.id))
      .map(({ id, coordinates, observedAt }) => [id, coordinates, observedAt]),
    [
      ["footprint:deck:the_nether:0", [12, 55, 0], 100],
      ["footprint:deck:the_nether:1", [12, 67, 0], 67],
    ],
  );
});

test("visited deck summaries keep distinct components and exclude currently obstructed stances", () => {
  const visit = (x: number, y: number) => ({
    dimension: "the_nether", position: { x, y, z: 0 }, visitedAt: 1, stale: false, fromPriorSession: false,
  });
  const floor = (y: number, offset = 0) => [0, 4, 8, 12].map((x) => visit(x + offset, y));
  const readObstruction = (obstruction: string): BlockReadSeam => (positions) => ({
    facts: positions.map(({ x, y, z }) => {
      if (x !== 4 || z !== 0 || y < 51 || y > 53) return { status: "unloaded", block: null };
      return { status: "observed", block: y === 51 ? "minecraft:stone" : y === 52 ? obstruction : "minecraft:air" };
    }),
  });
  const cases = [
    { name: "empty dimension", visits: [], expected: [] },
    { name: "separate corridors on the same elevation band", visits: [...floor(57), ...floor(60, 32)], expected: [] },
    { name: "six blocks apart is enough to distinguish elevation bands", visits: [...floor(52), ...floor(58)],
      expected: [[58, 58], [52, 52]] },
    { name: "stairs between floors five blocks apart do not create distinct bands",
      visits: [...floor(52), visit(12, 54), visit(12, 56), ...floor(57)], expected: [] },
    { name: "outer bands exactly eight blocks apart survive a closer intermediate band",
      center: { x: 0, y: 54, z: 0 }, visits: [...floor(50), ...floor(54), ...floor(58)],
      expected: [[50, 50], [58, 58]] },
    { name: "keeps only the three closest distinct bands",
      visits: [...floor(43), ...floor(51), ...floor(59), ...floor(67)],
      expected: [[59, 59], [51, 51], [67, 67]] },
    { name: "a deck stance on a slope can be closer to its peer than the seed floor",
      center: { x: 12, y: 58, z: 0 },
      visits: [visit(0, 48), visit(4, 49), visit(8, 50), visit(9, 50), visit(12, 52), ...floor(58)],
      expected: [[58, 58], [52, 52]] },
    { name: "centerless query uses the latest visit in this dimension", center: undefined,
      visits: [...floor(52), ...floor(60), ...floor(68), { ...visit(0, 68), visitedAt: 2 }],
      expected: [[68, 68], [60, 60], [52, 52]] },
    ...["minecraft:air", "minecraft:stone", "minecraft:water"].map((block) => ({
      name: block, visits: [...floor(52), ...floor(60)], readBlocks: readObstruction(block),
      expected: block === "minecraft:air" ? [[60, 60], [52, 52]] : [],
    })),
  ];
  for (const { name, visits, expected, ...options } of cases) {
    const decks = summarizeVisitedDecks(visits, {
      dimension: "the_nether", center: { x: 0, y: 57, z: 0 }, ...options,
    });
    assert.deepEqual(decks.map(({ nearest, access }) => [nearest.position.y, access?.y]), expected, name);
  }
  assert.deepEqual(summarizeVisitedDecks([], { dimension: "the_nether" }), []);
});

test("multi-term anchor queries rank direct term matches ahead of nearer unrelated waypoints and synthetic decks", async (t) => {
  const visit = (x: number, y: number) => ({
    dimension: "the_nether", position: { x, y, z: 0 }, visitedAt: y, stale: false, fromPriorSession: false,
  });
  const footprints = [
    ...[0, 4, 8, 12].map((x) => visit(x, 62)),
    ...[0, 4, 8, 12].map((x) => visit(x, 70)),
  ];
  const { memory, dispose } = await createSpatialHarness({
    readFootprints: () => footprints,
    sessionId: "relevance-ranking",
  });
  t.after(dispose);
  await memory.initialize();
  const context = contextFor(memory, "the_nether");
  const scope = context.spatialScope;

  await memory.markPlace({
    action: "set", dim: "the_nether", name: "portal_landing",
    position: { x: 1, y: 62, z: 0 }, note: "bridgehead arrival pad",
  });
  await memory.markPlace({
    action: "set", dim: "the_nether", name: "blaze_kill_station",
    position: { x: 120, y: 67, z: 0 }, note: "brick hallway",
  });
  await memory.markPlace({
    action: "set", dim: "the_nether", name: "fortress_corridor_north",
    position: { x: 140, y: 67, z: 0 }, note: "north brick corridor",
  });

  const result = await memory.searchAnchors({
    scope,
    center: [0.5, 62, 0.5],
    query: "fortress blaze spawner corridor",
    category: "all",
  }, context);

  const labels = result.anchors.map(({ label }) => label);
  assert.equal(labels[0], "fortress_corridor_north", `expected 2-term match first, got ${labels.join(", ")}`);
  assert.equal(labels[1], "blaze_kill_station", `expected 1-term match second, got ${labels.join(", ")}`);
  assert.ok(labels.indexOf("portal_landing") > labels.indexOf("blaze_kill_station"), labels.join(", "));
  assert.ok(labels.indexOf("visited_deck") > labels.indexOf("portal_landing"), labels.join(", "));
});
