import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test from "node:test";

import {
  readContractDefinition,
  validateDataValue,
} from "@ludensagent/capabilities/validation/contracts";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { minecraftAdapterModule } from "../src/module.ts";
import {
  COVERAGE_GRID_LEGEND,
  formatObservedCoverageSummary,
  queryObservedCoverage,
  summarizeObservedBoxCoverage,
} from "../src/spatial/coverage.ts";
import { readJson } from "./fixtures/base-assets.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import { createAdapter, createTransport, start } from "./fixtures/fake-transport.ts";
import { ADAPTER_WORLD_IDENTITY, createSpatialHarness } from "./fixtures/spatial-fixtures.ts";
import type { MinecraftFootprintFact } from "../src/spatial/footprints.ts";

function fp(
  dimension: string,
  x: number,
  y: number,
  z: number,
  visitedAt = 1_700_000_000_000
): MinecraftFootprintFact {
  return Object.freeze({
    dimension,
    position: Object.freeze({ x, y, z }),
    visitedAt,
    stale: false,
    fromPriorSession: false,
  });
}

test("queryObservedCoverage reports exact 432x432 coverage, interior gap center, nearest visited point, and 2D ASCII map", () => {
  // Region (0,0): X=0..431, Z=0..431 -> 27x27 = 729 chunks.
  // Simulate an observed corridor along Z=0..47 (cz=0..2) and X=0..47 (cx=0..2),
  // leaving an L-shaped / rectangular blank interior in the SE quadrant.
  const observed = new Set<string>();
  for (let cx = 0; cx < 27; cx += 1) {
    for (let cz = 0; cz < 3; cz += 1) observed.add(`${cx},${cz}`);
  }
  for (let cx = 0; cx < 3; cx += 1) {
    for (let cz = 0; cz < 27; cz += 1) observed.add(`${cx},${cz}`);
  }
  // 27*3 + 24*3 = 81 + 72 = 153 observed chunks; 729 - 153 = 576 blank chunks.
  const result = queryObservedCoverage({
    dimension: "the_nether",
    bounds: { minX: 0, maxX: 431, minZ: 0, maxZ: 431 },
    hasObservedChunk: (cx, cz) => observed.has(`${cx},${cz}`),
    footprints: [
      fp("the_nether", 20, 41, 20, 100),
      fp("the_nether", 42, 41, 44, 200),
      fp("overworld", 200, 64, 200, 999), // Different dimension must be ignored.
    ],
    referencePosition: { x: 20, y: 41, z: 20 },
    cellSize: 64,
    limit: 5,
  });

  assert.deepEqual(result.bounds, { minX: 0, maxX: 431, minZ: 0, maxZ: 431 });
  assert.equal(result.totalChunks, 729);
  assert.equal(result.observedChunks, 153);
  assert.equal(result.coveragePct, 21);
  assert.equal(result.gridCellBlocks, 64);
  assert.equal(result.gridRows.length, 7);
  assert.equal(result.legend, COVERAGE_GRID_LEGEND);
  assert.equal(result.truncated, false);
  assert.equal(result.largestGaps.length, 1);

  const gap = result.largestGaps[0]!;
  assert.equal(gap.chunks, 576);
  assert.equal(gap.areaBlocks, 576 * 256);
  assert.deepEqual(gap.bounds, { minX: 48, maxX: 431, minZ: 48, maxZ: 431 });
  assert.equal(observed.has(`${Math.floor(gap.center.x / 16)},${Math.floor(gap.center.z / 16)}`), false);
  assert.equal(gap.bearing, "SE");
  assert.ok(gap.distance !== undefined && gap.distance > 200);
  assert.deepEqual(gap.nearestVisited?.position, { x: 42, y: 41, z: 44 });
  assert.equal(gap.nearestVisited?.distanceFromReference, 32.6);

  // Top-left cell contains referencePosition (20, 20) -> '@' marker; bottom-right is blank '.'.
  assert.ok(result.gridRows[0]!.includes("@"), result.gridRows[0]);
  assert.ok(result.gridRows[6]!.endsWith("."), result.gridRows[6]);

  const summary = formatObservedCoverageSummary(result, "the_nether");
  assert.match(summary, /observed 153\/729 chunks \(21%\)/);
  assert.match(summary, /largest unobserved gaps: #1/);
  assert.match(summary, /nearest visited @\(42,41,44\) \(32\.6m from you, \d+(?:\.\d+)?m from gap edge\)/);
  assert.match(summary, /2D map \(cell=64m/);
  assert.ok(
    summary.indexOf("2D map") < summary.indexOf("largest unobserved gaps"),
    `expected 2D map before gap list: ${summary}`
  );
});

test("queryObservedCoverage guarantees L-shaped blank center lies inside an unobserved chunk and widens oversized grids", () => {
  // 4x4 chunk box where the top-right 3x3 is observed and only an L-shaped rim
  // along left col (cx=0) and bottom row (cz=3) is blank.
  // The bbox midpoint (cx=1.5, cz=1.5) is OBSERVED, so center must snap to an unobserved chunk.
  const isObs = (cx: number, cz: number) => cx >= 1 && cz <= 2;
  const lResult = queryObservedCoverage({
    dimension: "the_nether",
    bounds: { minX: 0, maxX: 63, minZ: 0, maxZ: 63 },
    hasObservedChunk: isObs,
    cellSize: 16,
  });
  assert.equal(lResult.largestGaps.length, 1);
  const c = lResult.largestGaps[0]!.center;
  assert.equal(isObs(Math.floor(c.x / 16), Math.floor(c.z / 16)), false);

  // 1024x1024 box (64x64 chunks) with cellSize=16 must auto-widen to 64m so grid stays <= 16x16.
  const wide = queryObservedCoverage({
    dimension: "overworld",
    bounds: { minX: 0, maxX: 1023, minZ: 0, maxZ: 1023 },
    hasObservedChunk: () => false,
    cellSize: 16,
  });
  assert.equal(wide.gridCellBlocks, 64);
  assert.equal(wide.gridRows.length, 16);
});

test("summarizeObservedBoxCoverage buckets fractions stably and rejects invalid bounds fail-closed", () => {
  const cases = [
    { label: "0% observed", count: 0, expected: 0 },
    { label: "1 of 100 chunks rounds up to 5% floor", count: 1, expected: 5 },
    { label: "36 of 100 chunks buckets to 35%", count: 36, expected: 35 },
    { label: "99 of 100 chunks caps at 95% ceiling", count: 99, expected: 95 },
    { label: "100% observed", count: 100, expected: 100 },
  ] as const;

  for (const tc of cases) {
    const out = summarizeObservedBoxCoverage(
      { minX: 0, maxX: 159, minZ: 0, maxZ: 159 },
      (cx, cz) => cz * 10 + cx < tc.count
    );
    assert.ok(out !== null, tc.label);
    assert.equal(out.observedChunks, tc.count, tc.label);
    assert.equal(out.totalChunks, 100, tc.label);
    assert.equal(out.bucketedPct, tc.expected, tc.label);
  }

  // Tiny (<4 chunks) and oversized (>16384 chunks) boxes return null.
  assert.equal(
    summarizeObservedBoxCoverage({ minX: 0, maxX: 15, minZ: 0, maxZ: 15 }, () => true),
    null
  );
  assert.equal(
    summarizeObservedBoxCoverage({ minX: 0, maxX: 4096, minZ: 0, maxZ: 4096 }, () => true),
    null
  );

  // Invalid inputs fail closed.
  const badInputs = [
    { label: "non-finite bounds", opts: { bounds: { minX: Number.NaN, maxX: 64, minZ: 0, maxZ: 64 } } },
    { label: "minX > maxX", opts: { bounds: { minX: 100, maxX: 0, minZ: 0, maxZ: 64 } } },
    { label: "minZ > maxZ", opts: { bounds: { minX: 0, maxX: 64, minZ: 100, maxZ: 0 } } },
    { label: "span > 1024", opts: { bounds: { minX: 0, maxX: 1200, minZ: 0, maxZ: 64 } } },
    { label: "cellSize < 16", opts: { bounds: { minX: 0, maxX: 64, minZ: 0, maxZ: 64 }, cellSize: 8 } },
    { label: "limit > 16", opts: { bounds: { minX: 0, maxX: 64, minZ: 0, maxZ: 64 }, limit: 20 } },
  ];
  for (const tc of badInputs) {
    assert.throws(
      () =>
        queryObservedCoverage({
          dimension: "the_nether",
          hasObservedChunk: () => false,
          ...tc.opts,
        }),
      TypeError,
      tc.label
    );
  }

  // Equal-size blank gaps tie-break deterministically by distance then coordinate order.
  const tied = queryObservedCoverage({
    dimension: "the_nether",
    bounds: { minX: 0, maxX: 47, minZ: 0, maxZ: 15 },
    hasObservedChunk: (cx) => cx === 1,
    referencePosition: { x: 40, y: 41, z: 8 },
    cellSize: 16,
    limit: 1,
  });
  assert.equal(tied.truncated, true);
  assert.equal(tied.largestGaps[0]?.bounds.minX, 32);

  // Fully observed box reports zero gaps.
  const full = queryObservedCoverage({
    dimension: "the_nether",
    bounds: { minX: 0, maxX: 31, minZ: 0, maxZ: 31 },
    hasObservedChunk: () => true,
    cellSize: 16,
  });
  assert.equal(full.coveragePct, 100);
  assert.equal(full.largestGaps.length, 0);
  assert.match(formatObservedCoverageSummary(full, "the_nether"), /no unobserved chunks in bounds/);
});

test("querySpatial coverage seam enforces fail-closed unavailability, explicit/default bounds, and negative autonomy", async () => {
  const baseBody = createCapabilityBody({
    dimension: "the_nether",
    position: { x: 24, y: 41, z: 24 },
  });
  const body = {
    ...baseBody,
    readFootprints: () => [fp("the_nether", 24, 41, 24, 500)],
  };

  // Fail-closed when spatial.hasObservedChunk is absent (never fabricates coverage from footprints).
  const unavailable = await createMinecraftCapabilities({ body }).querySpatial({
    mode: "coverage",
    bounds: { minX: 0, maxX: 63, minZ: 0, maxZ: 63 },
  });
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.stopReason, "spatial_unavailable");
  assert.equal(unavailable.coverage, undefined);

  // Works with explicit bounds and produces zero actions (negative autonomy: read-only).
  const spatial = {
    async ingestSnapshot() {
      return { ok: true };
    },
    hasObservedChunk(dim: string, cx: number, cz: number): boolean {
      return dim === "the_nether" && cx === 1 && cz === 1;
    },
  };
  const explicitRes = await createMinecraftCapabilities({ body, spatial }).querySpatial({
    mode: "coverage",
    bounds: { minX: 0, maxX: 63, minZ: 0, maxZ: 63 },
    cellSize: 16,
  });
  assert.equal(explicitRes.status, "completed");
  assert.equal(explicitRes.mode, "coverage");
  assert.deepEqual(explicitRes.actions, []);
  assert.equal(explicitRes.coverage?.observedChunks, 1);
  assert.equal(explicitRes.coverage?.totalChunks, 16);
  assert.equal(explicitRes.coverage?.largestGaps[0]?.chunks, 15);

  // Default bounds around center + maxHorizontalDistance.
  const centeredRes = await createMinecraftCapabilities({ body, spatial }).querySpatial({
    mode: "coverage",
    center: { x: 24, y: 41, z: 24 },
    maxHorizontalDistance: 32,
  });
  assert.equal(centeredRes.status, "completed");
  assert.ok(centeredRes.coverage !== undefined);
  assert.equal(centeredRes.coverage.observedChunks, 1);

  // Base template accepts coverage inputs and emits contract-valid coverage output.
  const caps = createMinecraftCapabilities({ body, spatial });
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    navigation: () => undefined,
    capabilities: () => caps,
    environment: () => ({
      worldIdentity: "world-cov",
      worldGeneration: "gen-1",
      dimension: "the_nether",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      ownerId: "owner-1",
    }),
  });
  const tpl = templates.find((entry) => entry.implementationId === "minecraft.base.spatial_query");
  assert.ok(tpl !== undefined);
  const tplRes = await tpl.invoke({
    operationId: "op-cov-1",
    inputs: {
      mode: "coverage",
      bounds: { minX: 0, maxX: 63, minZ: 0, maxZ: 63 },
      cellSize: 32,
    },
    reservedEffects: [],
  });
  assert.equal(tplRes.receipt.status, "completed");
  const out = tplRes.output as Record<string, unknown>;
  const outputContract = readContractDefinition(
    await readJson("assets/contracts/minecraft-java-1.20.1/spatial-query.output.contract.json"),
    { id: "ludens.minecraft.java.contract.spatial.query.output", version: "2" }
  );
  validateDataValue(outputContract.output, out, "output");
  assert.equal(out.status, "completed");
  assert.equal(out.mode, "coverage");
  const cov = out.coverage as Record<string, unknown>;
  assert.equal(cov.observedChunks, 1);
  assert.equal(cov.totalChunks, 16);
});

test("MinecraftSpatialMemory.hasObservedChunk tracks observed chunks per dimension without leaking across dimensions", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, {
    now: () => 1_700_000_000_000,
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    closeTimeoutMs: 50,
  });
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, {
    game: { dimension: "minecraft:the_nether" },
    entity: {
      position: { x: 35.5, y: 42, z: 20.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
      height: 1.8,
    },
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 20,
    isAlive: true,
    inventory: { slots: Array.from({ length: 46 }, () => null) },
    entities: {},
    blockAt: (position: { x: number; y: number; z: number }) => ({
      name: position.y <= 41 ? "netherrack" : "air",
      position,
    }),
    blockAtCursor: () => ({ name: "netherrack", position: { x: 35, y: 41, z: 20 } }),
    entityAtCursor: () => null,
  });

  const snapshot = adapter.captureSnapshot();
  const dim = snapshot.dimension;
  const otherDim = dim === "the_nether" ? "overworld" : "the_nether";
  const harness = await createSpatialHarness({
    sourceEpoch: snapshot.sourceEpoch,
    sessionId: "coverage-session",
  });
  try {
    await harness.memory.initialize();
    const report = await harness.memory.ingestSnapshot(snapshot);
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.ok(report.accepted > 0);

    // Observed block at (35, 41, 20) -> chunk (2, 1) in `dim`.
    assert.equal(harness.memory.hasObservedChunk(dim, 2, 1), true);
    assert.equal(harness.memory.hasObservedChunk(dim, 10, 10), false);
    assert.equal(harness.memory.hasObservedChunk(otherDim, 2, 1), false);
    assert.equal(harness.memory.hasObservedChunk(dim, 2.5, 1), false);
  } finally {
    await adapter.shutdown().catch(() => undefined);
    await harness.dispose();
  }
});

test("spatial.query surfaces coverage (2D blank map) in the 95-char preview and bounds/dimension in the top 7 input fields", async () => {
  const skill = (await readJson("assets/skills/base/spatial-query.skill.json")) as {
    definition: { version: string; description: string };
  };
  const inputContract = (await readJson(
    "assets/contracts/minecraft-java-1.20.1/spatial-query.input.contract.json"
  )) as {
    input: { fields: Record<string, unknown> };
  };

  assert.equal(skill.definition.version, "1.0.6");
  const preview = skill.definition.description.slice(0, 95);
  assert.match(preview, /coverage \(2D blank map\)/, `preview was: ${preview}`);
  const topFields = Object.keys(inputContract.input.fields).slice(0, 7);
  assert.ok(topFields.includes("bounds"), `expected bounds in top 7 fields, got ${topFields.join(", ")}`);
  assert.ok(topFields.includes("dimension"), `expected dimension in top 7 fields, got ${topFields.join(", ")}`);
});

test("queryObservedCoverage splits wrapping blank rings by quadrant and reports quadrant coverage percentages", () => {
  // 24x24 chunk box (X=-192..191, Z=-192..191 -> cx=-12..11, cz=-12..11).
  // Explored core sits inside the NE quadrant (cx=2..7, cz=-8..-3), surrounded
  // on all 4 sides by blank chunks that previously collapsed into 1 ring.
  const observed = new Set<string>();
  for (let cx = 2; cx <= 7; cx += 1) {
    for (let cz = -8; cz <= -3; cz += 1) {
      observed.add(`${cx},${cz}`);
    }
  }
  const res = queryObservedCoverage({
    dimension: "the_nether",
    bounds: { minX: -192, maxX: 191, minZ: -192, maxZ: 191 },
    hasObservedChunk: (cx, cz) => observed.has(`${cx},${cz}`),
    footprints: [
      fp("the_nether", 40, 75, -120, 100),
      fp("the_nether", 120, 75, -56, 200),
    ],
    referencePosition: { x: 120, y: 75, z: -56 },
    cellSize: 64,
    limit: 5,
  });

  // Ring is split into 4 quadrant regions (144 chunks each for NW/SW/SE, 108 for NE).
  assert.equal(res.largestGaps.length, 4);
  const gapSizes = res.largestGaps.map((g) => g.chunks);
  assert.deepEqual(gapSizes, [144, 144, 144, 108]);
  // Every reported gap center lies in an unobserved chunk and stays within its own quadrant.
  for (const gap of res.largestGaps) {
    assert.equal(
      observed.has(`${Math.floor(gap.center.x / 16)},${Math.floor(gap.center.z / 16)}`),
      false
    );
    assert.ok(gap.bounds.maxX - gap.bounds.minX < 200, JSON.stringify(gap.bounds));
    assert.ok(gap.bounds.maxZ - gap.bounds.minZ < 200, JSON.stringify(gap.bounds));
  }
  // Quadrant breakdown exposes NE=25% (36/144) vs 0% in NW/SW/SE.
  assert.deepEqual(res.quadrantSplit, { x: 0, z: 0 });
  assert.deepEqual(
    res.quadrants?.map((q) => [q.label, q.coveragePct]),
    [
      ["NW", 0],
      ["NE", 25],
      ["SW", 0],
      ["SE", 0],
    ]
  );

  const summary = formatObservedCoverageSummary(res, "the_nether");
  assert.match(summary, /box quadrants \(box-center X=0, Z=0\): NW 0%, NE 25%, SW 0%, SE 0%/);
  assert.doesNotMatch(summary, /540 chunks/);
  assert.ok(
    summary.indexOf("2D map") < summary.indexOf("largest unobserved gaps"),
    `expected 2D map ahead of gap list: ${summary}`
  );

  // When limit returns >4 gaps, structured largestGaps keeps all items while the
  // inline summary stays compact (2D map + top 4 gaps + overflow count).
  const multiObserved = new Set<string>();
  for (let cx = 0; cx < 16; cx += 1) {
    for (let cz = 0; cz < 16; cz += 1) {
      if (cx % 2 === 0 || cz % 2 === 0) multiObserved.add(`${cx},${cz}`);
    }
  }
  const manyGaps = queryObservedCoverage({
    dimension: "the_nether",
    bounds: { minX: 0, maxX: 255, minZ: 0, maxZ: 255 },
    hasObservedChunk: (cx, cz) => multiObserved.has(`${cx},${cz}`),
    referencePosition: { x: 8, y: 40, z: 8 },
    cellSize: 64,
    limit: 8,
  });
  assert.equal(manyGaps.largestGaps.length, 8);
  const manySummary = formatObservedCoverageSummary(manyGaps, "the_nether");
  assert.ok(
    manySummary.indexOf("2D map") < manySummary.indexOf("largest unobserved gaps"),
    manySummary
  );
  assert.match(manySummary, /#4 /);
  assert.doesNotMatch(manySummary, /#5 /);
  assert.match(manySummary, /\+4 more in coverage\.largestGaps/);
  assert.ok(manySummary.length < 1_000, `expected compact summary, got ${manySummary.length} chars`);

  // A 100% blank large box (0 observed inside bbox) must NOT be artificially split.
  const allBlank = queryObservedCoverage({
    dimension: "the_nether",
    bounds: { minX: -192, maxX: 191, minZ: -192, maxZ: 191 },
    hasObservedChunk: () => false,
    cellSize: 64,
  });
  assert.equal(allBlank.coveragePct, 0);
  assert.equal(allBlank.largestGaps.length, 1);
  assert.equal(allBlank.largestGaps[0]?.chunks, 576);
});

test("querySpatial supports cross-dimension coverage/anchors/deepest without mixing Overworld coordinates or live block reads", async (t) => {
  let liveBlockReads = 0;
  let routeProbes = 0;
  const scopedDims: string[] = [];
  const baseBody = createCapabilityBody({
    dimension: "overworld",
    position: { x: 1000, y: 70, z: 1000 },
  });
  const body = {
    ...baseBody,
    readBlocks(positions: readonly { x: number; y: number; z: number }[]) {
      liveBlockReads += 1;
      return baseBody.readBlocks(positions);
    },
    readFootprints: () => [
      fp("overworld", 1000, 70, 1000, 1000),
      fp("the_nether", 24, 41, 24, 500),
      fp("the_nether", 40, 34, 24, 600),
    ],
  };
  const spatial = {
    async ingestSnapshot() {
      return { ok: true };
    },
    hasObservedChunk(dim: string, cx: number, cz: number): boolean {
      return dim === "the_nether" && cx === 1 && cz === 1;
    },
    createScope(dim: string) {
      scopedDims.push(dim);
      return {
        providerId: "test",
        worldId: "w",
        spaceId: dim,
        representation: "voxel-3d" as const,
        frameRef: { providerId: "test", resourceType: "spatial-frame", resourceId: "f", revision: "1" },
      };
    },
    async searchAnchors() {
      return {
        anchors: [
          {
            id: "a1",
            category: "resource" as const,
            label: "warped_nylium",
            coordinates: [48, 35, 24] as const,
            observedAt: 600,
          },
        ],
        totalMatched: 1,
        truncated: false,
        diagnostics: { completeness: "complete" as const, failedProviderIds: [], notQueriedProviderIds: [], truncated: false, issues: [] },
      };
    },
    async searchRouteCandidate() {
      routeProbes += 1;
      throw new Error("cross-dimension query must never run route probes from current-dimension feet");
    },
  };
  const caps = createMinecraftCapabilities({ body, spatial });

  await t.test("cross-dimension coverage defaults bounds to visited target-dimension extent and omits player marker", async () => {
    const res = await caps.querySpatial({ mode: "coverage", dimension: "the_nether", cellSize: 64 });
    assert.equal(res.status, "completed", res.summary);
    assert.equal(res.dimension, "the_nether");
    assert.ok(res.coverage !== undefined);
    assert.equal(res.coverage.observedChunks, 1);
    assert.ok(res.coverage.bounds.minX < 24 && res.coverage.bounds.maxX > 40, JSON.stringify(res.coverage.bounds));
    assert.equal(res.coverage.gridRows.some((row) => row.includes("@")), false, res.coverage.gridRows.join("\n"));
    assert.equal(res.coverage.largestGaps[0]?.nearestVisited?.distanceFromReference, undefined);
    assert.match(res.summary, /coverage the_nether, current=overworld/);
    assert.match(res.summary, /nearest visited @\(.+\) \(\d+(?:\.\d+)?m from gap edge\)/);
    assert.doesNotMatch(res.summary, /from you/);
  });

  await t.test("cross-dimension coverage on unvisited dimension without bounds fails closed", async () => {
    const res = await caps.querySpatial({ mode: "coverage", dimension: "the_end" });
    assert.equal(res.status, "blocked", res.summary);
    assert.equal(res.stopReason, "no_reference_for_dimension");
    assert.equal(res.dimension, "the_end");
  });

  await t.test("cross-dimension anchors scopes to target dimension and skips live route probes", async () => {
    const res = await caps.querySpatial({ mode: "anchors", dimension: "the_nether", query: "warped_nylium" });
    assert.equal(res.status, "completed", res.summary);
    assert.equal(res.dimension, "the_nether");
    assert.deepEqual(scopedDims, ["the_nether"]);
    assert.equal(routeProbes, 0);
    assert.equal(res.anchors.length, 1);
    assert.match(res.summary, /the_nether/);
  });

  await t.test("cross-dimension deepest/farthest require explicit center/origin and skip live Overworld block reads", async () => {
    const missingRef = await caps.querySpatial({ mode: "deepest", dimension: "the_nether" });
    assert.equal(missingRef.status, "blocked");
    assert.equal(missingRef.stopReason, "no_reference_for_dimension");

    const beforeReads = liveBlockReads;
    const explicitDeep = await caps.querySpatial({
      mode: "deepest",
      dimension: "the_nether",
      center: { x: 24, y: 41, z: 24 },
      maxHorizontalDistance: 64,
    });
    assert.equal(explicitDeep.status, "completed", explicitDeep.summary);
    assert.equal(explicitDeep.dimension, "the_nether");
    assert.equal(explicitDeep.points?.[0]?.position.y, 34);
    assert.equal(liveBlockReads, beforeReads, "cross-dimension deepest must not read live current-dimension blocks");
  });

  await t.test("invalid dimension fails closed", async () => {
    const bad = await caps.querySpatial({ mode: "coverage", dimension: "nether" as never });
    assert.equal(bad.status, "rejected");
    assert.equal(bad.stopReason, "invalid_input");
  });

  await t.test("spatialFor exposes nonStandableMaterials and coverageQueryNote", () => {
    const opts = minecraftAdapterModule.spatialFor?.({
      environment: {
        sourceId: "s",
        sourceEpoch: "1",
        worldId: "w",
        generation: "g",
      },
      world: { worldKey: "w", worldId: "w", generation: "g" },
      dimension: "the_nether",
    }) as { nonStandableMaterials?: readonly string[]; coverageQueryNote?: string } | undefined;
    assert.ok(opts !== undefined);
    assert.ok(opts.nonStandableMaterials?.includes("lava"));
    assert.ok(opts.nonStandableMaterials?.includes("flowing_lava"));
    assert.ok(opts.nonStandableMaterials?.includes("fire"));
    assert.match(opts.coverageQueryNote ?? "", /spatial\.query\(mode="coverage"\)/);
  });
});
