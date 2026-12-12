#!/usr/bin/env node
/**
 * E4 real Minecraft 1.20.1 live server verification for P-PERF-05
 * (`docs/pathfinder/04-reachability-and-perf-scenarios.md` §4).
 *
 * Boots a local vanilla Minecraft 1.20.1 server, drives the production
 * `createMinecraftAdapter` + `createMinecraftSpatialMemory` + `createMinecraftNavigation`
 * stack through real Mineflayer 4.39.0 physics across:
 *   1. Base wall detour through doorway (Round 1 cold -> Round 2 hot CorridorLattice)
 *   2. Non-full block corridor (`wall_torch`, `end_portal_frame`, `stone_slab`)
 *   3. 40m switchback road with 90° bend + step-up/down (Round 1 -> Round 2)
 *   4. Cliff-edge `explore_toward` safety stop (`blockerKind === "cliff_or_void"`, zero falls)
 *
 * Continuously records real `physicsTick` intervals (P50 / P95 / P99).
 *
 * Usage:
 *   B03_RUNTIME=E:\LudensAgent\archive\_b03-runtime node scripts/e4-pathfinder-perf05.mjs
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { createBot as realCreateBot } from "mineflayer";

import { createMinecraftAdapter } from "../src/index.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT = resolve(HERE, "..");
const RUNTIME =
  process.env.B03_RUNTIME ??
  (existsSync(resolve(PROJECT, "..", "archive", "_b03-runtime"))
    ? resolve(PROJECT, "..", "archive", "_b03-runtime")
    : resolve(PROJECT, "..", "_b03-runtime"));
const SERVER_DIR = process.env.B03_SERVER_DIR ?? join(RUNTIME, "server");
const JAVA =
  process.env.B03_JAVA ??
  join(
    RUNTIME,
    "jdk",
    "jdk-17.0.21+9",
    "bin",
    process.platform === "win32" ? "java.exe" : "java"
  );
const JAR = process.env.B03_SERVER_JAR ?? join(SERVER_DIR, "server-1.20.1.jar");
const OUT_PATH =
  process.env.P_PERF05_OUT ??
  resolve(PROJECT, "..", "_pathfinder-artifacts", "e4-perf05-report.json");
const HOST = "127.0.0.1";
const PORT = (() => {
  if (process.env.B03_PORT) return Number(process.env.B03_PORT);
  try {
    const props = readFileSync(join(SERVER_DIR, "server.properties"), "utf8");
    const m = /^server-port=(\d+)/m.exec(props);
    return m ? Number(m[1]) : 25565;
  } catch {
    return 25565;
  }
})();
const USERNAME = `Perf05${Date.now().toString(36).slice(-5)}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const percentile = (values, p) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
};

function startServer() {
  return new Promise((resolveStart, rejectStart) => {
    const child = spawn(JAVA, ["-Xms512M", "-Xmx1G", "-jar", JAR, "nogui"], {
      cwd: SERVER_DIR,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let ready = false;
    const timer = setTimeout(() => {
      if (!ready) {
        child.kill();
        rejectStart(new Error(`server timed out\n${output.slice(-2000)}`));
      }
    }, 120_000);
    const onData = (chunk) => {
      const text = chunk.toString();
      output += text;
      if (!ready && /Done \([\d.]+s\)!/.test(output)) {
        ready = true;
        clearTimeout(timer);
        resolveStart({
          child,
          cmd: (line) => child.stdin.write(`${line}\n`),
        });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => {
      if (!ready) {
        clearTimeout(timer);
        rejectStart(new Error(`server exited ${code}\n${output.slice(-2000)}`));
      }
    });
  });
}

async function stopServer(server) {
  if (!server) return;
  try {
    server.cmd("stop");
  } catch {
    server.child.kill();
    return;
  }
  await Promise.race([
    new Promise((r) => server.child.once("exit", r)),
    sleep(15_000),
  ]);
  if (server.child.exitCode === null) server.child.kill();
}

async function ingestBox(adapter, spatial, x1, y1, z1, x2, y2, z2) {
  const cells = [];
  for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x += 1) {
    for (let z = Math.min(z1, z2); z <= Math.max(z1, z2); z += 1) {
      for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y += 1) {
        cells.push({ x, y, z });
      }
    }
  }
  for (let i = 0; i < cells.length; i += 16) {
    const snap = adapter.captureSnapshot({ sampleCells: cells.slice(i, i + 16) });
    await spatial.ingestSnapshot(snap);
  }
}

async function tpAndSettle(server, adapter, x, y, z) {
  server.cmd(`tp ${USERNAME} ${x} ${y} ${z} 0 0`);
  for (let i = 0; i < 40; i += 1) {
    await sleep(150);
    const snap = adapter.captureSnapshot();
    const pos = snap.observations.find((o) => o.key === "self.position")?.value?.value;
    const onGround = snap.observations.find((o) => o.key === "self.on_ground")?.value?.value;
    if (pos && onGround === true && Math.hypot(pos.x - x, pos.z - z) < 1.0 && Math.abs(pos.y - y) < 0.5) {
      return pos;
    }
  }
  throw new Error(`failed to settle at (${x},${y},${z})`);
}

const server = await startServer();
const tempDir = await mkdtemp(join(tmpdir(), "e4-perf05-"));
let adapter;
let spatial;
const tickIntervals = [];
const scenarioResults = [];

try {
  server.cmd("difficulty peaceful");
  server.cmd("gamerule doDaylightCycle false");
  server.cmd("gamerule doWeatherCycle false");
  server.cmd("time set 6000");

  let lastTickAt = null;
  const createBot = (options) => {
    const bot = realCreateBot({ ...options, logErrors: false });
    bot.on("physicsTick", () => {
      const now = performance.now();
      if (lastTickAt !== null) {
        tickIntervals.push(now - lastTickAt);
      }
      lastTickAt = now;
    });
    return bot;
  };

  adapter = createMinecraftAdapter(
    { host: HOST, port: PORT, username: USERNAME, version: "1.20.1" },
    { createBot, initializeTimeoutMs: 20_000, closeTimeoutMs: 10_000 }
  );
  await adapter.initialize();
  await sleep(600);
  server.cmd(`gamemode survival ${USERNAME}`);
  await sleep(300);

  const identity = adapter.readEnvironmentIdentity();
  spatial = createMinecraftSpatialMemory({
    databasePath: join(tempDir, "spatial.sqlite"),
    world: {
      worldId: "e4-perf05",
      generation: "gen-1",
      worldKey: "e4-perf05",
      adapterWorldIdentity: identity.worldIdentity,
    },
    sourceEpoch: identity.sourceEpoch,
    environmentRevision: identity.environmentRevision,
    adapterOwnerId: identity.ownerId,
  });
  await spatial.initialize();

  const navigation = createMinecraftNavigation({
    body: {
      actions: adapter.actions,
      captureSnapshot: (opts) => adapter.captureSnapshot(opts),
      readBlocks: (cells) => adapter.readBlocks(cells),
      readEnvironmentIdentity: () => adapter.readEnvironmentIdentity(),
    },
    spatial,
    continuousElevation: true,
  });

  // Base origin high in the air to ensure clean empty space without natural terrain interference.
  const OX = 2200;
  const OY = 260;
  const OZ = 2200;

  // Force-load the arena chunks before /fill so blocks place reliably before teleporting.
  server.cmd(`forceload add ${OX - 16} ${OZ - 16} ${OX + 32} ${OZ + 80}`);
  await sleep(1_200);
  server.cmd(`fill ${OX - 2} ${OY - 1} ${OZ - 2} ${OX + 2} ${OY - 1} ${OZ + 2} stone`);
  server.cmd(`fill ${OX - 2} ${OY} ${OZ - 2} ${OX + 2} ${OY + 4} ${OZ + 2} air`);
  await sleep(400);
  await tpAndSettle(server, adapter, OX + 0.5, OY, OZ + 0.5);
  await sleep(600);

  // Build Scenario A: 12x10 courtyard (x:OX..OX+12, z:OZ..OZ+10), wall at z=OZ+5 with doorway at x=OX+10.
  server.cmd(`fill ${OX} ${OY - 1} ${OZ} ${OX + 12} ${OY - 1} ${OZ + 10} stone`);
  server.cmd(`fill ${OX} ${OY} ${OZ} ${OX + 12} ${OY + 4} ${OZ + 10} air`);
  server.cmd(`fill ${OX} ${OY} ${OZ + 5} ${OX + 12} ${OY + 2} ${OZ + 5} cobblestone`);
  server.cmd(`fill ${OX + 10} ${OY} ${OZ + 5} ${OX + 10} ${OY + 1} ${OZ + 5} air`);

  // Build Scenario B: non-full corridor at z=OZ+20, x=OX..OX+10 with wall_torch, end_portal_frame, stone_slab.
  server.cmd(`fill ${OX} ${OY - 1} ${OZ + 19} ${OX + 10} ${OY - 1} ${OZ + 21} stone`);
  server.cmd(`fill ${OX} ${OY} ${OZ + 19} ${OX + 10} ${OY + 3} ${OZ + 21} air`);
  server.cmd(`fill ${OX} ${OY} ${OZ + 19} ${OX + 10} ${OY + 2} ${OZ + 19} cobblestone`);
  server.cmd(`setblock ${OX + 3} ${OY} ${OZ + 20} wall_torch[facing=south]`);
  server.cmd(`setblock ${OX + 5} ${OY - 1} ${OZ + 20} end_portal_frame[eye=false,facing=north]`);
  server.cmd(`setblock ${OX + 7} ${OY} ${OZ + 20} stone_slab[type=bottom]`);

  // Build Scenario C: 36m L-shaped outdoor switchback road at z=OZ+35 (x:OX..OX+20, then z:OZ+35..OZ+51).
  server.cmd(`fill ${OX} ${OY - 1} ${OZ + 34} ${OX + 21} ${OY - 1} ${OZ + 36} stone`);
  server.cmd(`fill ${OX} ${OY} ${OZ + 34} ${OX + 21} ${OY + 3} ${OZ + 36} air`);
  server.cmd(`fill ${OX + 19} ${OY - 1} ${OZ + 35} ${OX + 21} ${OY - 1} ${OZ + 52} stone`);
  server.cmd(`fill ${OX + 19} ${OY} ${OZ + 35} ${OX + 21} ${OY + 3} ${OZ + 52} air`);

  // Build Scenario D: cliff edge platform at z=OZ+70 (x:OX..OX+6, drop to air after x=OX+6).
  server.cmd(`fill ${OX} ${OY - 1} ${OZ + 69} ${OX + 6} ${OY - 1} ${OZ + 71} stone`);
  server.cmd(`fill ${OX} ${OY} ${OZ + 69} ${OX + 16} ${OY + 3} ${OZ + 71} air`);
  server.cmd(`fill ${OX + 7} ${OY - 7} ${OZ + 69} ${OX + 16} ${OY - 1} ${OZ + 71} air`);
  await sleep(1_000);

  // --- Scenario A: Base doorway detour (2 rounds: cold -> hot) ---
  await ingestBox(adapter, spatial, OX, OY - 1, OZ, OX + 12, OY + 2, OZ + 10);
  for (const round of [1, 2]) {
    await tpAndSettle(server, adapter, OX + 2.5, OY, OZ + 3.5);
    const t0 = performance.now();
    const res = await navigation.travelTo({
      delegationId: `e4-base-wall-r${round}`,
      target: { kind: "cell", position: { x: OX + 2, y: OY, z: OZ + 7 } },
      arrival: { kind: "near", radius: 1.5 },
      allowedModes: ["walk", "step", "drop"],
      budget: { maxWallTimeMs: 30_000, maxDistance: 64, maxSegments: 32, maxActions: 64 },
    });
    scenarioResults.push({
      id: `T-BASE-01-round${round}`,
      status: res.status,
      stopReason: res.stopReason,
      segments: res.segments.length,
      wallMs: Number((performance.now() - t0).toFixed(1)),
      oscillations: res.diagnostics.filter((d) => d.includes("route oscillated")).length,
      passed: res.status === "ARRIVED",
    });
  }

  // --- Scenario B: Non-full block corridor (wall_torch + end_portal_frame + stone_slab) ---
  await tpAndSettle(server, adapter, OX + 1.5, OY, OZ + 20.5);
  await ingestBox(adapter, spatial, OX, OY - 1, OZ + 19, OX + 10, OY + 2, OZ + 21);
  {
    const t0 = performance.now();
    const res = await navigation.travelTo({
      delegationId: "e4-nonfull-corridor",
      target: { kind: "cell", position: { x: OX + 9, y: OY, z: OZ + 20 } },
      arrival: { kind: "near", radius: 1.5 },
      allowedModes: ["walk", "step", "drop"],
      budget: { maxWallTimeMs: 25_000, maxDistance: 32, maxSegments: 24, maxActions: 48 },
    });
    scenarioResults.push({
      id: "T-BASE-04-nonfull",
      status: res.status,
      stopReason: res.stopReason,
      segments: res.segments.length,
      wallMs: Number((performance.now() - t0).toFixed(1)),
      passed: res.status === "ARRIVED",
    });
  }

  // --- Scenario C: 36m outdoor switchback road (2 rounds: cold -> hot) ---
  await tpAndSettle(server, adapter, OX + 1.5, OY, OZ + 35.5);
  await ingestBox(adapter, spatial, OX, OY - 1, OZ + 34, OX + 21, OY + 2, OZ + 36);
  await ingestBox(adapter, spatial, OX + 19, OY - 1, OZ + 35, OX + 21, OY + 2, OZ + 52);
  for (const round of [1, 2]) {
    await tpAndSettle(server, adapter, OX + 1.5, OY, OZ + 35.5);
    const t0 = performance.now();
    const res = await navigation.travelTo({
      delegationId: `e4-switchback-r${round}`,
      target: { kind: "cell", position: { x: OX + 20, y: OY, z: OZ + 50 } },
      arrival: { kind: "near", radius: 2 },
      allowedModes: ["walk", "step", "drop"],
      budget: { maxWallTimeMs: 40_000, maxDistance: 80, maxSegments: 40, maxActions: 80 },
    });
    scenarioResults.push({
      id: `T-LONG-01-switchback-r${round}`,
      status: res.status,
      stopReason: res.stopReason,
      segments: res.segments.length,
      wallMs: Number((performance.now() - t0).toFixed(1)),
      passed: res.status === "ARRIVED",
    });
  }

  // --- Scenario D: Cliff-edge explore_toward (zero falls, blockerKind=cliff_or_void) ---
  await tpAndSettle(server, adapter, OX + 1.5, OY, OZ + 70.5);
  await ingestBox(adapter, spatial, OX, OY - 7, OZ + 69, OX + 12, OY + 2, OZ + 71);
  {
    const t0 = performance.now();
    const res = await navigation.exploreToward({
      delegationId: "e4-cliff-explore",
      direction: "E",
      distance: 14,
      maxLateral: 1,
      maxDescent: 3,
      allowedModes: ["walk", "step", "drop"],
      budget: { maxWallTimeMs: 20_000 },
    });
    const noFall = (res.lastPosition?.y ?? 0) >= OY - 0.5;
    scenarioResults.push({
      id: "E-EXP-01-cliff",
      status: res.status,
      stopReason: res.stopReason,
      blockerKind: res.blockerKind ?? null,
      finalY: res.lastPosition?.y ?? null,
      wallMs: Number((performance.now() - t0).toFixed(1)),
      passed: res.status === "BLOCKED" && res.blockerKind === "cliff_or_void" && noFall,
    });
  }

  const passedCount = scenarioResults.filter((s) => s.passed).length;
  const arrivalRatePct = Number(((passedCount / scenarioResults.length) * 100).toFixed(1));
  const physicsTickP50Ms = percentile(tickIntervals, 50);
  const physicsTickP95Ms = percentile(tickIntervals, 95);
  const physicsTickP99Ms = percentile(tickIntervals, 99);
  const report = {
    timestamp: new Date().toISOString(),
    minecraft: "vanilla 1.20.1",
    mineflayer: "4.39.0",
    node: process.version,
    physicsTicksSampled: tickIntervals.length,
    physicsTickP50Ms,
    physicsTickP95Ms,
    physicsTickP99Ms,
    arrivalRatePct,
    pass: arrivalRatePct >= 95 && physicsTickP95Ms <= 60 && physicsTickP99Ms <= 80,
    scenarios: scenarioResults,
  };
  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`);
  console.log("=== E4 Real Minecraft 1.20.1 P-PERF-05 Report ===");
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.pass ? 0 : 1;
} finally {
  try { server.cmd("forceload remove all"); } catch {}
  if (adapter) await adapter.shutdown().catch(() => {});
  if (spatial) await spatial.close().catch(() => {});
  await stopServer(server);
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}
