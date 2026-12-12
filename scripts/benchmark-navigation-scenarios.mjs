#!/usr/bin/env node
/**
 * Offline pathfinder reachability & performance benchmark suite (P-PERF-01..04).
 *
 * Implements the quantitative regression gates defined in
 * `docs/pathfinder/04-reachability-and-perf-scenarios.md` §4 over deterministic
 * synthetic 3D worlds using the production `MinecraftSpatialMemory`,
 * `CorridorLattice`, and `createMinecraftNavigation` coordinator.
 *
 * Usage:
 *   node scripts/benchmark-navigation-scenarios.mjs [--json]
 *
 * Run after `npm run build` (uses `dist/` when present, or `src/` directly under Node 24).
 */

import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import Database from "better-sqlite3";
import {
  CorridorLattice,
  MAX_CORRIDOR_CELLS_PER_DIM,
  VoxelMap,
} from "@ludensagent/minecraft-3d-memory";

import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
import { createFakeBody } from "../test/fixtures/navigation-body.ts";
import {
  NAVIGATION_DIM,
  NAVIGATION_NOW,
  blockStateObservation,
} from "../test/fixtures/navigation-fixtures.ts";
import {
  ADAPTER_WORLD_IDENTITY,
  EPOCH,
  GENERATION,
  WORLD_ID,
  snapshotOf,
} from "../test/fixtures/spatial-fixtures.ts";

const JSON_ONLY = process.argv.includes("--json");
const point = (x, y, z) => ({ x, y, z });
const keyOf = (x, y, z) => `${x},${y},${z}`;

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

function median(values) {
  return percentile(values, 50);
}

function mean(values) {
  if (values.length === 0) return 0;
  return Number((values.reduce((acc, v) => acc + v, 0) / values.length).toFixed(3));
}

function makeWorld() {
  const map = new Map();
  const api = {
    map,
    set(x, y, z, name, properties = {}) {
      map.set(keyOf(x, y, z), { name, properties });
      return api;
    },
    fill(x1, y1, z1, x2, y2, z2, name, properties = {}) {
      for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x += 1) {
        for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y += 1) {
          for (let z = Math.min(z1, z2); z <= Math.max(z1, z2); z += 1) {
            api.set(x, y, z, name, properties);
          }
        }
      }
      return api;
    },
    isSolid(x, y, z) {
      const cell = map.get(keyOf(x, y, z));
      return cell !== undefined && cell.name !== "air" && cell.name !== "water" && cell.name !== "lava";
    },
    toObservations() {
      const out = [];
      for (const [k, v] of map.entries()) {
        const [x, y, z] = k.split(",").map(Number);
        out.push(blockStateObservation({ x, y, z }, v.name, v.properties));
      }
      return out;
    },
    makeBody(start) {
      const base = createFakeBody({ position: start, solid: api.isSolid });
      return {
        ...base,
        captureSnapshot(req) {
          const snap = base.captureSnapshot(req);
          return {
            ...snap,
            observations: snap.observations.map((obs) => {
              if (obs.subject.kind !== "block") return obs;
              const entry = map.get(keyOf(obs.subject.position.x, obs.subject.position.y, obs.subject.position.z));
              if (entry === undefined) return { ...obs, status: "unknown", value: undefined };
              return {
                ...obs,
                status: "observed",
                value: {
                  type: "json",
                  schemaId: "minecraft.block_state.v1",
                  value: { name: entry.name, properties: entry.properties },
                },
              };
            }),
          };
        },
        readBlocks(positions) {
          return {
            onlineState: "online",
            capturedAt: NAVIGATION_NOW,
            sourceEpoch: EPOCH,
            environmentRevision: "fixture-env:overworld",
            worldIdentity: ADAPTER_WORLD_IDENTITY,
            dimension: NAVIGATION_DIM,
            facts: positions.map((pos) => {
              const entry = map.get(keyOf(pos.x, pos.y, pos.z));
              return entry === undefined
                ? { position: pos, status: "unobserved", block: null, stateId: null, properties: null, origin: "local_sensor", method: "bot.blockAt", observedAt: NAVIGATION_NOW }
                : { position: pos, status: "observed", block: entry.name, stateId: null, properties: entry.properties, origin: "local_sensor", method: "bot.blockAt", observedAt: NAVIGATION_NOW };
            }),
          };
        },
      };
    },
  };
  return api;
}

function wrapSpatialWithStats(memory) {
  const searchStats = [];
  const wrapped = {
    ...memory,
    async searchRouteCandidate(request) {
      const result = await memory.searchRouteCandidate(request);
      if (result.stats) {
        searchStats.push({
          edges: result.stats.edgesEvaluated,
          nodes: result.stats.nodesExpanded,
          durationMs: result.stats.durationMs,
          maxSyncSliceMs: result.stats.maxSyncSliceMs,
          status: result.status,
        });
      }
      return result;
    },
    resolveCorridorRelays: memory.resolveCorridorRelays.bind(memory),
    reportCorridorSegmentBlocked: memory.reportCorridorSegmentBlocked.bind(memory),
    recordCorridorTransition: memory.recordCorridorTransition.bind(memory),
    queryCorridorEntries: memory.queryCorridorEntries.bind(memory),
    queryNearestCorridor: memory.queryNearestCorridor.bind(memory),
    verifyRouteTransition: memory.verifyRouteTransition.bind(memory),
    ingestSnapshot: memory.ingestSnapshot.bind(memory),
    readDiagnostics: memory.readDiagnostics.bind(memory),
    probeRouteFrontier: memory.probeRouteFrontier.bind(memory),
    resolveShaftWaypoints: memory.resolveShaftWaypoints.bind(memory),
  };
  return { wrapped, searchStats };
}

/* -------------------------------------------------------------------------- */
/* P-PERF-01: 24x24x10 Multi-Room Base Cross-Wall Routing (Cold vs Hot)       */
/* -------------------------------------------------------------------------- */
async function runPerf01() {
  const dir = await mkdtemp(join(tmpdir(), "perf01-"));
  const world = makeWorld();
  // 24x24 base (x:0..23, z:0..23), floor y=63, air y=64..67, outer walls + internal room dividers with 3 doorways.
  world.fill(0, 63, 0, 23, 63, 23, "stone").fill(0, 64, 0, 23, 67, 23, "air");
  // Outer walls
  world.fill(0, 64, 0, 23, 66, 0, "cobblestone");
  world.fill(0, 64, 23, 23, 66, 23, "cobblestone");
  world.fill(0, 64, 0, 0, 66, 23, "cobblestone");
  world.fill(23, 64, 0, 23, 66, 23, "cobblestone");
  // Cross interior walls at x=12 and z=12 creating 4 rooms:
  // Doorway 1 (NW<->NE): (12, 64..65, 2)
  // Doorway 2 (NE<->SE): (21, 64..65, 12)
  // Doorway 3 (SE<->SW): (12, 64..65, 21)
  // Leaves NW<->SW separated by a wall so crossing NW->SW routes around the base loop through doors!
  world.fill(12, 64, 1, 12, 66, 22, "cobblestone");
  world.fill(1, 64, 12, 22, 66, 12, "cobblestone");
  world.fill(12, 64, 2, 12, 65, 2, "air");
  world.fill(21, 64, 12, 21, 65, 12, "air");
  world.fill(12, 64, 21, 12, 65, 21, "air");

  // 30 deterministic cross-wall origin/target pairs across the 4 rooms.
  const pairs = [];
  const nw = [point(3, 64, 10), point(5, 64, 9), point(8, 64, 10), point(10, 64, 10), point(6, 64, 8)];
  const sw = [point(3, 64, 14), point(5, 64, 15), point(8, 64, 14), point(10, 64, 14), point(6, 64, 16)];
  const ne = [point(14, 64, 10), point(16, 64, 9), point(14, 64, 6)];
  const se = [point(14, 64, 14), point(16, 64, 15), point(14, 64, 18)];
  for (let i = 0; i < 15; i += 1) {
    pairs.push([nw[i % nw.length], sw[i % sw.length]]);
  }
  for (let i = 0; i < 15; i += 1) {
    pairs.push([ne[i % ne.length], se[i % se.length]]);
  }

  // Known main corridor loop connecting all 4 rooms via the 3 doorways.
  const loopPath = [
    ...Array.from({ length: 10 }, (_, i) => point(3 + i, 64, 10 - Math.min(8, i))),
    ...Array.from({ length: 10 }, (_, i) => point(12 + i, 64, 2)),
    ...Array.from({ length: 20 }, (_, i) => point(21, 64, 2 + i)),
    ...Array.from({ length: 10 }, (_, i) => point(21 - i, 64, 21)),
    ...Array.from({ length: 8 }, (_, i) => point(12 - i, 64, 21)),
    ...Array.from({ length: 8 }, (_, i) => point(4, 64, 21 - i)),
  ];

  async function runMode(hot) {
    const memory = createMinecraftSpatialMemory({
      databasePath: join(dir, hot ? "hot.sqlite" : "cold.sqlite"),
      sourceEpoch: EPOCH,
      sessionId: hot ? "p1-hot" : "p1-cold",
      world: { worldId: WORLD_ID, generation: GENERATION, adapterWorldIdentity: ADAPTER_WORLD_IDENTITY },
    });
    try {
      await memory.initialize();
    await memory.ingestSnapshot(snapshotOf(world.toObservations(), { capturedAt: NAVIGATION_NOW }));
    if (hot) {
      // Seed clean bidirectional corridor loop along the 3 doors.
      const fwd = [
        ...Array.from({ length: 9 }, (_, z) => point(6, 64, 10 - z)), // (6,10)->(6,2)
        ...Array.from({ length: 16 }, (_, x) => point(6 + x, 64, 2)), // (6,2)->(21,2) through door (12,2)
        ...Array.from({ length: 20 }, (_, z) => point(21, 64, 2 + z)), // (21,2)->(21,21) through door (21,12)
        ...Array.from({ length: 16 }, (_, x) => point(21 - x, 64, 21)), // (21,21)->(6,21) through door (12,21)
        ...Array.from({ length: 8 }, (_, z) => point(6, 64, 21 - z)), // (6,21)->(6,14)
      ];
      for (const path of [fwd, [...fwd].reverse()]) {
        path.forEach((p, idx) => {
          memory.recordCorridorTransition({
            dim: NAVIGATION_DIM,
            position: p,
            observedAt: NAVIGATION_NOW + idx * 100,
            operationId: `seed-${path === fwd ? "fwd" : "rev"}`,
            isDoorway: (p.x === 12 && (p.z === 2 || p.z === 21)) || (p.x === 21 && p.z === 12),
          });
        });
      }
      // Also connect room interiors to the corridor backbone.
      for (const branch of [
        [point(3, 64, 10), point(4, 64, 10), point(5, 64, 10), point(6, 64, 10)],
        [point(10, 64, 10), point(9, 64, 10), point(8, 64, 10), point(7, 64, 10), point(6, 64, 10)],
        [point(3, 64, 14), point(4, 64, 14), point(5, 64, 14), point(6, 64, 14)],
        [point(10, 64, 14), point(9, 64, 14), point(8, 64, 14), point(7, 64, 14), point(6, 64, 14)],
        [point(14, 64, 10), point(15, 64, 10), point(16, 64, 10), point(17, 64, 10), point(18, 64, 10), point(19, 64, 10), point(20, 64, 10), point(21, 64, 10)],
        [point(14, 64, 14), point(15, 64, 14), point(16, 64, 14), point(17, 64, 14), point(18, 64, 14), point(19, 64, 14), point(20, 64, 14), point(21, 64, 14)],
      ]) {
        for (const dirPath of [branch, [...branch].reverse()]) {
          dirPath.forEach((p, idx) => {
            memory.recordCorridorTransition({
              dim: NAVIGATION_DIM,
              position: p,
              observedAt: NAVIGATION_NOW + 10_000 + idx * 100,
              operationId: `branch-${idx}-${dirPath[0].x}-${dirPath[0].z}`,
            });
          });
        }
      }
    }

    let arrived = 0;
    let oscillations = 0;
    let budgetHits = 0;
    const perPairEdges = [];
    const maxSlices = [];
    const { wrapped, searchStats } = wrapSpatialWithStats(memory);

    for (let i = 0; i < pairs.length; i += 1) {
      const [from, to] = pairs[i];
      const beforeStats = searchStats.length;
      const body = world.makeBody({ x: from.x + 0.5, y: from.y, z: from.z + 0.5 });
      const nav = createMinecraftNavigation({
        body,
        spatial: wrapped,
        now: () => Date.now(),
        continuousElevation: true,
      });
      const res = await nav.travelTo({
        delegationId: `p1-${hot ? "hot" : "cold"}-${i}`,
        target: { kind: "cell", position: to },
        arrival: { kind: "near", radius: 1.5 },
        allowedModes: ["walk", "step", "drop"],
        budget: { maxDistance: 120, maxSegments: 64, maxActions: 64, maxSearchRuns: 24 },
      });
      if (res.status === "ARRIVED") arrived += 1;
      if (res.status === "BUDGET_EXHAUSTED") budgetHits += 1;
      oscillations += res.diagnostics.filter((d) => d.includes("route oscillated")).length;
      const sliceStats = searchStats.slice(beforeStats);
      perPairEdges.push(sliceStats.reduce((sum, s) => sum + s.edges, 0));
      for (const s of sliceStats) maxSlices.push(s.maxSyncSliceMs);
    }
    return {
      pairs: pairs.length,
      arrivalRate: Number(((arrived / pairs.length) * 100).toFixed(1)),
      oscillations,
      searchBudgetRate: Number(((budgetHits / pairs.length) * 100).toFixed(1)),
      medianEdges: median(perPairEdges),
      meanEdges: mean(perPairEdges),
      maxSyncSliceP99Ms: percentile(maxSlices, 99),
    };
    } finally {
      await memory.close().catch(() => undefined);
    }
  }

  try {
    const cold = await runMode(false);
    const hot = await runMode(true);
    const edgeReductionPct = cold.medianEdges > 0
      ? Number((((cold.medianEdges - hot.medianEdges) / cold.medianEdges) * 100).toFixed(1))
      : 0;
    return {
      cold,
      hot,
      edgeReductionPct,
      pass:
        hot.arrivalRate === 100 &&
        hot.oscillations === 0 &&
        hot.searchBudgetRate === 0 &&
        hot.maxSyncSliceP99Ms < 10,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/* -------------------------------------------------------------------------- */
/* P-PERF-02: Long-Range Scaling (64m / 128m / 256m, Cold Reopen vs Hot)      */
/* -------------------------------------------------------------------------- */
async function runPerf02() {
  const results = {};
  for (const length of [64, 128, 256]) {
    const dir = await mkdtemp(join(tmpdir(), `perf02-${length}-`));
    const dbPath = join(dir, "spatial.sqlite");
    try {
      const world = makeWorld();
      const half = Math.floor(length / 2);
      const path = [];
      for (let x = 0; x <= half; x += 1) {
        for (const z of [-1, 0, 1]) {
          world.set(x, 63, z, "stone").fill(x, 64, z, x, 66, z, "air");
        }
        path.push(point(x, 64, 0));
      }
      for (let z = 1; z <= length - half; z += 1) {
        for (const x of [half - 1, half, half + 1]) {
          world.set(x, 63, z, "stone").fill(x, 64, z, x, 66, z, "air");
        }
        path.push(point(half, 64, z));
      }
      const target = path[path.length - 1];

      const setup = createMinecraftSpatialMemory({
        databasePath: dbPath,
        sourceEpoch: EPOCH,
        sessionId: "p2-setup",
        world: { worldId: WORLD_ID, generation: GENERATION, adapterWorldIdentity: ADAPTER_WORLD_IDENTITY },
      });
      await setup.initialize();
      await setup.ingestSnapshot(snapshotOf(world.toObservations(), { capturedAt: NAVIGATION_NOW }));
      await setup.checkpoint();
      await setup.close();

      async function measure(hot) {
        const mem = createMinecraftSpatialMemory({
          databasePath: dbPath,
          sourceEpoch: EPOCH,
          sessionId: hot ? "p2-hot" : "p2-cold",
          world: { worldId: WORLD_ID, generation: GENERATION, adapterWorldIdentity: ADAPTER_WORLD_IDENTITY },
        });
        await mem.initialize();
        if (hot) {
          path.forEach((p, idx) => {
            mem.recordCorridorTransition({
              dim: NAVIGATION_DIM,
              position: p,
              observedAt: NAVIGATION_NOW + idx * 100,
              operationId: `road-${length}`,
            });
          });
        }
        const { wrapped, searchStats } = wrapSpatialWithStats(mem);
        const body = world.makeBody(point(0.5, 64, 0.5));
        const nav = createMinecraftNavigation({
          body,
          spatial: wrapped,
          now: () => Date.now(),
          continuousElevation: true,
        });
        const t0 = performance.now();
        const res = await nav.travelTo({
          delegationId: `p2-${length}-${hot ? "hot" : "cold"}`,
          target: { kind: "cell", position: target },
          arrival: { kind: "near", radius: 2 },
          allowedModes: ["walk", "step", "drop"],
          budget: {
            maxDistance: length + 40,
            maxSegments: Math.max(64, length),
            maxActions: Math.max(64, length),
            maxSearchRuns: Math.max(32, Math.ceil(length / 4)),
            maxWallTimeMs: 30_000,
          },
        });
        const wallMs = Number((performance.now() - t0).toFixed(2));
        await mem.close();
        const totalEdges = searchStats.reduce((s, r) => s + r.edges, 0);
        const maxSegEdges = searchStats.reduce((m, r) => Math.max(m, r.edges), 0);
        const searchDurationMs = Number(searchStats.reduce((s, r) => s + r.durationMs, 0).toFixed(2));
        return {
          status: res.status,
          stopReason: res.stopReason,
          searches: searchStats.length,
          totalEdges,
          maxSegmentEdges: maxSegEdges,
          searchDurationMs,
          wallMs,
          maxSyncSliceP99Ms: percentile(searchStats.map((s) => s.maxSyncSliceMs), 99),
        };
      }

      const cold = await measure(false);
      const hot = await measure(true);
      results[`${length}m`] = { cold, hot };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const pass =
    results["64m"].hot.status === "ARRIVED" &&
    results["128m"].hot.status === "ARRIVED" &&
    results["256m"].hot.status === "ARRIVED" &&
    results["256m"].hot.maxSyncSliceP99Ms < 10;
  return { ...results, pass };
}

/* -------------------------------------------------------------------------- */
/* P-PERF-03: 100 Short-Range Invalid / Sealed Target Fast-Fail               */
/* -------------------------------------------------------------------------- */
async function runPerf03() {
  const dir = await mkdtemp(join(tmpdir(), "perf03-"));
  try {
    const world = makeWorld();
    // Enclosed 16x16 observed base (with outer walls so unobserved chunks beyond x=14 / z=14 are behind solid walls),
    // plus an inner sealed room around (7,64,7) containing a solid pillar, an unsupported pit, and a low-headroom cell.
    world.fill(-2, 63, -2, 14, 63, 14, "stone").fill(-2, 64, -2, 14, 67, 14, "air");
    world.fill(-2, 64, -2, 14, 66, -2, "cobblestone");
    world.fill(-2, 64, 14, 14, 66, 14, "cobblestone");
    world.fill(-2, 64, -2, -2, 66, 14, "cobblestone");
    world.fill(14, 64, -2, 14, 66, 14, "cobblestone");
    // Sealed 3x3 room around (7,64,7) filled with stone pillar at (7,64..65,7).
    for (let x = 5; x <= 9; x += 1) {
      for (let z = 5; z <= 9; z += 1) {
        if (x === 5 || x === 9 || z === 5 || z === 9) {
          world.fill(x, 64, z, x, 66, z, "cobblestone");
        }
      }
    }
    world.set(7, 64, 7, "stone").set(7, 65, 7, "stone");
    // Unsupported air pit at (3,64,11)
    world.fill(3, 58, 11, 3, 63, 11, "air");
    // Headroom blocked at (11,64,3)
    world.set(11, 65, 3, "stone");

    const mem = createMinecraftSpatialMemory({
      databasePath: join(dir, "spatial.sqlite"),
      sourceEpoch: EPOCH,
      sessionId: "p3",
      world: { worldId: WORLD_ID, generation: GENERATION, adapterWorldIdentity: ADAPTER_WORLD_IDENTITY },
    });
    await mem.initialize();
    await mem.ingestSnapshot(snapshotOf(world.toObservations(), { capturedAt: NAVIGATION_NOW }));

    const templates = [
      { target: point(7, 64, 7), arrival: { kind: "exact" } },
      { target: point(7, 64, 7), arrival: { kind: "near", radius: 2 } },
      { target: point(3, 64, 11), arrival: { kind: "exact" } },
      { target: point(11, 64, 3), arrival: { kind: "exact" } },
    ];
    const edges = [];
    const latencies = [];
    let falseInsufficient = 0;

    for (let i = 0; i < 100; i += 1) {
      const spec = templates[i % templates.length];
      const body = world.makeBody(point(2.5, 64, 7.5));
      const nav = createMinecraftNavigation({
        body,
        spatial: mem,
        now: () => NAVIGATION_NOW,
        continuousElevation: true,
      });
      const t0 = performance.now();
      const res = await nav.travelTo({
        delegationId: `p3-${i}`,
        target: { kind: "cell", position: spec.target },
        arrival: spec.arrival,
        allowedModes: ["walk", "step", "drop"],
      });
      latencies.push(performance.now() - t0);
      edges.push(res.budget.used.searchEdges);
      if (res.status === "INSUFFICIENT_EVIDENCE") falseInsufficient += 1;
    }
    await mem.close();
    const meanEdges = mean(edges);
    const meanLatencyMs = mean(latencies);
    const p99LatencyMs = percentile(latencies, 99);
    return {
      runs: 100,
      falseInsufficientRate: Number(((falseInsufficient / 100) * 100).toFixed(1)),
      meanEdges,
      meanLatencyMs,
      p99LatencyMs,
      pass: falseInsufficient === 0 && meanEdges < 8_000 && meanLatencyMs < 20,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/* -------------------------------------------------------------------------- */
/* P-PERF-04: CorridorLattice 16,384 Full-Capacity Index Benchmark            */
/* -------------------------------------------------------------------------- */
async function runPerf04() {
  const dir = await mkdtemp(join(tmpdir(), "perf04-"));
  const dbPath = join(dir, "spatial.sqlite");
  try {
    const map = new VoxelMap(WORLD_ID);
    map.beginSession("p4");
    const lattice = new CorridorLattice();
    lattice.attachVoxelMap(map);

    // Populate a 128x128 grid of 2x2x2 buckets = 16,384 buckets (256m x 256m snake path).
    const gridSide = 128; // 128 * 128 = 16,384 buckets
    let t = NAVIGATION_NOW;
    for (let row = 0; row < gridSide; row += 1) {
      const z = row * 2;
      const forward = row % 2 === 0;
      for (let col = 0; col < gridSide; col += 1) {
        const bx = forward ? col : gridSide - 1 - col;
        const x = bx * 2;
        lattice.recordMeasuredTransition({
          dim: NAVIGATION_DIM,
          position: point(x, 64, z),
          observedAt: t,
          operationId: `fill-${row}`,
        });
        t += 100;
      }
      // Step to next row to maintain connected lattice across all 16,384 buckets.
      if (row + 1 < gridSide) {
        const endX = (forward ? gridSide - 1 : 0) * 2;
        lattice.recordMeasuredTransition({
          dim: NAVIGATION_DIM,
          position: point(endX, 64, (row + 1) * 2),
          observedAt: t,
          operationId: `fill-step-${row}`,
        });
        t += 100;
      }
    }
    const populatedBuckets = lattice.cellCount(NAVIGATION_DIM);

    // 200 macro relay queries across ~150m spans.
    const queryLatencies = [];
    let queryHits = 0;
    for (let i = 0; i < 200; i += 1) {
      const rowA = (i * 3) % 40;
      const from = point((i % 30) * 2, 64, rowA * 2);
      const to = point(((i % 30) + 75) * 2, 64, rowA * 2);
      const t0 = performance.now();
      const plan = lattice.resolveCorridorRelays({ dim: NAVIGATION_DIM, from, to });
      queryLatencies.push(performance.now() - t0);
      if (plan !== null) queryHits += 1;
    }

    // 1,000 continuous step writes triggering Hot-Protected LRU eviction at 16,384 capacity.
    const writeLatencies = [];
    for (let i = 0; i < 1_000; i += 1) {
      const t0 = performance.now();
      lattice.recordMeasuredTransition({
        dim: NAVIGATION_DIM,
        position: point(1000 + i * 2, 64, 0),
        observedAt: t,
        operationId: `evict-${i}`,
      });
      writeLatencies.push(performance.now() - t0);
      t += 100;
    }

    // 1,000 ChangeReport invalidations via VoxelMap.
    const invalidationLatencies = [];
    for (let i = 0; i < 1_000; i += 1) {
      const x = (i % 120) * 2;
      const z = Math.floor(i / 120) * 2;
      const t0 = performance.now();
      map.observe({
        worldId: WORLD_ID,
        dim: NAVIGATION_DIM,
        pos: point(x, 64, z),
        state: { name: "cobblestone", properties: {} },
        stateComplete: true,
        evidence: "seen",
        observedAt: t + i,
        source: "vision",
        sessionId: "p4",
        sequence: i + 1,
      });
      invalidationLatencies.push(performance.now() - t0);
    }

    // Measure SQLite table storage size and cold load time for 16,384 persisted rows.
    const mem = createMinecraftSpatialMemory({
      databasePath: dbPath,
      sourceEpoch: EPOCH,
      sessionId: "p4-persist",
      world: { worldId: WORLD_ID, generation: GENERATION, adapterWorldIdentity: ADAPTER_WORLD_IDENTITY },
    });
    await mem.initialize();
    let pt = NAVIGATION_NOW;
    for (let i = 0; i < MAX_CORRIDOR_CELLS_PER_DIM; i += 1) {
      const bx = i % 128;
      const bz = Math.floor(i / 128);
      mem.recordCorridorTransition({
        dim: NAVIGATION_DIM,
        position: point(bx * 2, 64, bz * 2),
        observedAt: pt,
        operationId: "p4-disk",
      });
      pt += 100;
    }
    await mem.checkpoint();
    await mem.close();

    const dbVacuum = new Database(dbPath);
    dbVacuum.pragma("wal_checkpoint(TRUNCATE)");
    dbVacuum.exec("VACUUM");
    const rowCount = dbVacuum.prepare("SELECT COUNT(*) AS n FROM corridor_lattice_cells").get().n;
    const scanStart = performance.now();
    const loadedRows = dbVacuum
      .prepare("SELECT dim, bx, by, bz, ax, ay, az, out_mask, hits, last_visited_at, flags FROM corridor_lattice_cells")
      .all();
    const tableLoadMs = Number((performance.now() - scanStart).toFixed(2));
    dbVacuum.close();
    const dbStat = await stat(dbPath);
    const dbMb = Number((dbStat.size / (1024 * 1024)).toFixed(3));

    const coldMem = createMinecraftSpatialMemory({
      databasePath: dbPath,
      sourceEpoch: EPOCH,
      sessionId: "p4-cold-load",
      world: { worldId: WORLD_ID, generation: GENERATION, adapterWorldIdentity: ADAPTER_WORLD_IDENTITY },
    });
    const loadStart = performance.now();
    await coldMem.initialize();
    const fullInitMs = Number((performance.now() - loadStart).toFixed(2));
    await coldMem.close();

    const queryP50Ms = percentile(queryLatencies, 50);
    const queryP99Ms = percentile(queryLatencies, 99);
    const writeP50Ms = percentile(writeLatencies, 50);
    const writeP99Ms = percentile(writeLatencies, 99);
    const invalidationP99Ms = percentile(invalidationLatencies, 99);
    return {
      populatedBuckets,
      persistedRows: rowCount,
      loadedRows: loadedRows.length,
      queryHits,
      queryP50Ms,
      queryP99Ms,
      writeP50Ms,
      writeP99Ms,
      invalidationP99Ms,
      sqliteFileMb: dbMb,
      tableLoadMs,
      fullInitMs,
      pass:
        populatedBuckets === MAX_CORRIDOR_CELLS_PER_DIM &&
        queryP50Ms < 2 &&
        queryP99Ms < 5 &&
        invalidationP99Ms < 0.1 &&
        dbMb <= 1.5 &&
        tableLoadMs < 25,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const report = {
  timestamp: new Date().toISOString(),
  node: process.version,
  scenarios: {
    "P-PERF-01": await runPerf01(),
    "P-PERF-02": await runPerf02(),
    "P-PERF-03": await runPerf03(),
    "P-PERF-04": await runPerf04(),
  },
};

if (JSON_ONLY) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log("=== Pathfinder Offline Benchmark (P-PERF-01..04) ===");
  console.log(JSON.stringify(report, null, 2));
}
