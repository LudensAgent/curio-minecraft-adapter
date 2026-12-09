#!/usr/bin/env node
/**
 * E4 harness: real Minecraft Java 1.20.1 server + Mineflayer 4.39.0.
 *
 * The harness owns a local vanilla server and drives the production Adapter
 * through first spawn, kicked-before-spawn, unexpected end, shutdown, death
 * with respawn disabled, source epoch rotation, and Core/L4 same-owner
 * observation. Downloaded server/JDK assets live outside this repository;
 * pass their locations with B03_RUNTIME or the individual path variables.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { createBot as realCreateBot } from "mineflayer";
import { Vec3 } from "vec3";

import { createMinecraftAdapter, MinecraftAdapterError } from "../src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT = resolve(HERE, "..");
const RUNTIME = process.env.B03_RUNTIME ?? resolve(PROJECT, "..", "_b03-runtime");
const SERVER_DIR = process.env.B03_SERVER_DIR ?? join(RUNTIME, "server");
const EVIDENCE_DIR = process.env.B03_EVIDENCE_DIR ?? join(RUNTIME, "evidence");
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
const EVIDENCE_PATH = process.env.B03_EVIDENCE ?? join(EVIDENCE_DIR, "e4-minecraft-1.20.1.json");
const HOST = "127.0.0.1";
const PORT = Number(process.env.B03_PORT ?? 25565);
// A fresh offline username per run avoids reusing player data from a prior
// run that intentionally ended while dead (respawn:false persists that state).
const USERNAME = process.env.B03_USERNAME ?? `Ludens${Date.now().toString(36).slice(-6)}`;
const VERSION = "1.20.1";

// B04 L5 intake is composition-owned. The fixed contract artifact is installed
// manually; when it is absent, the E4 run records that scenario as Not Run.
let l5 = null;
try {
  const [inMemory, provider, intake] = await Promise.all([
    import("@ludensagent/cognitive-resources/world/in-memory"),
    import("@ludensagent/cognitive-resources/world/provider"),
    import("../examples/consumer/l5-observation-intake.ts"),
  ]);
  l5 = { ...inMemory, ...provider, ...intake };
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  l5 = null;
}

mkdirSync(EVIDENCE_DIR, { recursive: true });

function packageVersion(name) {
  return JSON.parse(readFileSync(join(PROJECT, "node_modules", name, "package.json"), "utf8")).version;
}

function javaVersion() {
  const result = spawnSync(JAVA, ["-version"], { encoding: "utf8" });
  return `${result.stderr}${result.stdout}`.trim().split(/\r?\n/).slice(0, 3).join(" | ");
}

const evidence = {
  startedAt: new Date().toISOString(),
  environment: {
    minecraftServer: "vanilla 1.20.1",
    serverJar: JAR,
    serverJarSha256: `sha256:${createHash("sha256").update(readFileSync(JAR)).digest("hex")}`,
    mineflayer: packageVersion("mineflayer"),
    minecraftProtocol: packageVersion("minecraft-protocol"),
    minecraftData: packageVersion("minecraft-data"),
    node: process.version,
    java: javaVersion(),
    auth: "offline",
    respawn: false,
    viewer: Object.keys(
      JSON.parse(readFileSync(join(PROJECT, "package.json"), "utf8")).dependencies
    ).some((name) => /viewer/i.test(name))
      ? "viewer dependency present"
      : "no viewer dependency; adapter never starts one",
    reconnectPolicy: "no adapter scheduler; verified by connection and server-join counts",
    host: HOST,
    port: PORT,
    usernamePrefix: USERNAME,
  },
  scenarios: [],
  notRun: [],
  commands: [],
};

const failures = [];

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function observation(snapshot, key) {
  return snapshot.observations.find((entry) => entry.key === key);
}

function observationValue(snapshot, key) {
  return observation(snapshot, key)?.value?.value;
}

function notRun(name, reason, level = "E4") {
  evidence.notRun.push({ name, level, reason });
  console.log(`NOT RUN ${name}: ${reason}`);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function waitFor(predicate, timeoutMs, label) {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

function startServer() {
  return new Promise((resolveStart, rejectStart) => {
    const logPath = join(EVIDENCE_DIR, "server-e4.log");
    const log = createWriteStream(logPath);
    const child = spawn(JAVA, ["-Xms512M", "-Xmx1G", "-jar", JAR, "nogui"], {
      cwd: SERVER_DIR,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let stderr = "";
    let ready = false;
    const timer = setTimeout(() => {
      if (ready) return;
      child.kill();
      rejectStart(new Error(`server did not become ready\n${output.slice(-3000)}\n${stderr.slice(-3000)}`));
    }, 180_000);

    const onChunk = (chunk) => {
      const text = chunk.toString();
      output += text;
      log.write(text);
      for (const line of text.split(/\r?\n/)) {
        if (/Done \(|Starting minecraft server|joined the game|left the game|Kicked|whitelist|Ludens|Stopping/.test(line)) {
          console.log(`[server] ${line}`);
        }
      }
      if (!ready && /Done \([\d.]+s\)!/.test(output)) {
        ready = true;
        clearTimeout(timer);
        resolveStart({ child, log, logPath, output: () => output });
      }
    };

    child.stdout.on("data", onChunk);
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      log.write(chunk);
    });
    child.on("exit", (code) => {
      log.end();
      if (!ready) {
        clearTimeout(timer);
        rejectStart(new Error(`server exited ${code}\n${output.slice(-3000)}\n${stderr.slice(-3000)}`));
      }
    });
  });
}

function command(server, value) {
  evidence.commands.push({ at: new Date().toISOString(), value });
  server.child.stdin.write(`${value}\n`);
}

function serverMatchCount(server, pattern) {
  return (server.output().match(pattern) ?? []).length;
}

async function stopServer(server) {
  if (!server) return;
  try {
    command(server, "stop");
  } catch {
    server.child.kill();
    return;
  }
  const exited = new Promise((resolveExit) => server.child.once("exit", resolveExit));
  await Promise.race([exited, sleep(30_000)]);
  if (server.child.exitCode === null) server.child.kill();
  server.log.end();
}

let connectionIndex = 0;
const openAdapters = new Set();

function makeConnection(overrides = {}, target = {}) {
  const username = `${USERNAME}${connectionIndex++}`;
  const host = target.host ?? HOST;
  const port = target.port ?? PORT;
  const calls = [];
  const bots = [];
  const statsList = [];
  const createBot = (options) => {
    calls.push(options);
    // Harness-only: keep expected late-error probes from printing SDK logs.
    const bot = realCreateBot({ ...options, logErrors: false });
    const stats = {
      kickedAt: [],
      endedAt: [],
      deaths: 0,
      respawnEvents: 0,
      respawnCalls: 0,
      respawnCommands: [],
      clientCommands: [],
      writes: [],
      botVersion: bot.version,
    };
    statsList.push(stats);

    const client = bot._client;
    const write = client.write.bind(client);
    client.write = (name, params) => {
      stats.writes.push({ name, params });
      if (name === "client_command") {
        stats.clientCommands.push(params);
        const action = params?.actionId ?? params?.payload ?? params?.action;
        if (action === 0) stats.respawnCommands.push(params);
      }
      return write(name, params);
    };
    bot.on("kicked", () => stats.kickedAt.push(performance.now()));
    bot.on("end", () => stats.endedAt.push(performance.now()));
    bot.on("death", () => {
      stats.deaths += 1;
    });
    bot.on("respawn", () => {
      stats.respawnEvents += 1;
    });
    const respawn = bot.respawn;
    if (typeof respawn === "function") {
      bot.respawn = (...args) => {
        stats.respawnCalls += 1;
        return respawn(...args);
      };
    }

    bots.push(bot);
    return bot;
  };

  const adapter = createMinecraftAdapter(
    { host, port, username, version: VERSION },
    { createBot, initializeTimeoutMs: 15_000, closeTimeoutMs: 10_000, ...overrides }
  );
  openAdapters.add(adapter);
  return { adapter, calls, bots, statsList, username, host, port };
}

async function closeOpenAdapters() {
  const adapters = [...openAdapters];
  openAdapters.clear();
  await Promise.all(
    adapters.map((adapter) =>
      Promise.race([adapter.shutdown().catch(() => {}), sleep(2_000)])
    )
  );
}

/**
 * A7c: same-owner navigation evidence. The navigation coordinator is created
 * over the production adapter body (actions, snapshots, identity). The module's
 * internal spatial owner is not exposed, so this harness opens a spatial owner
 * with the same adapter world/epoch/owner identity instead of a second model.
 */
const A7_PLATFORM = Object.freeze({
  floorY: 300,
  feetY: 301,
  straight: Object.freeze({
    name: "straight-windows",
    start: Object.freeze({ x: 1991.5, y: 301, z: 1992.5, yaw: -90, pitch: 0 }),
    target: Object.freeze({ x: 2026, y: 301, z: 1992 }),
    cells: Object.freeze({ x1: 1989, x2: 2028, z1: 1991, z2: 1993, y1: 300, y2: 302 }),
  }),
  turn: Object.freeze({
    name: "narrow-turn",
    start: Object.freeze({ x: 2041.5, y: 301, z: 2000.5, yaw: -90, pitch: 0 }),
    target: Object.freeze({ x: 2058, y: 301, z: 2007 }),
    cells: Object.freeze({ x1: 2039, x2: 2059, z1: 1999, z2: 2001, y1: 300, y2: 302 }),
    cells2: Object.freeze({ x1: 2057, x2: 2059, z1: 2001, z2: 2010, y1: 300, y2: 302 }),
  }),
  step: Object.freeze({
    name: "step-up-down",
    start: Object.freeze({ x: 2061.5, y: 301, z: 2022.5, yaw: -90, pitch: 0 }),
    target: Object.freeze({ x: 2075, y: 301, z: 2022 }),
    cells: Object.freeze({ x1: 2059, x2: 2077, z1: 2021, z2: 2023, y1: 300, y2: 303 }),
  }),
  jump: Object.freeze({
    name: "jump-gap",
    start: Object.freeze({ x: 2079.5, y: 301, z: 2032.5, yaw: -90, pitch: 0 }),
    target: Object.freeze({ x: 2093, y: 301, z: 2032 }),
    // The bounded column scan for a jump reaches four blocks below the feet
    // and the envelope above the head.
    cells: Object.freeze({ x1: 2077, x2: 2095, z1: 2031, z2: 2033, y1: 295, y2: 305 }),
    allowedModes: Object.freeze(["walk", "jump"]),
    window: Object.freeze({ min: [2084, 295, 2030], max: [2091, 306, 2036] }),
    probeTransition: Object.freeze({
      kind: "jump",
      from: Object.freeze({ x: 2085.5, y: 301, z: 2032.5 }),
      to: Object.freeze({ x: 2087.5, y: 301, z: 2032.5 }),
    }),
  }),
  drop: Object.freeze({
    name: "drop-ledge",
    start: Object.freeze({ x: 2097.5, y: 301, z: 2042.5, yaw: -90, pitch: 0 }),
    target: Object.freeze({ x: 2114, y: 300, z: 2042 }),
    // Include the lower column so the drop's landing height is fully proven.
    cells: Object.freeze({ x1: 2095, x2: 2116, z1: 2041, z2: 2043, y1: 295, y2: 302 }),
    allowedModes: Object.freeze(["walk", "drop"]),
  }),
});

const a7Navigation = { level: "A7c", setup: null, cases: [], cancellation: null };
// Loaded lazily when the A7 section starts so the SQLite-backed spatial owner
// and navigation graph do not affect the earlier real-server scenarios.
let a7CreateSpatialMemory = null;
let a7CreateNavigation = null;
let a7NavigationRules = null;

function a7CellGrid(bounds) {
  const cells = [];
  for (let x = bounds.x1; x <= bounds.x2; x += 1) {
    for (let z = bounds.z1; z <= bounds.z2; z += 1) {
      for (let y = bounds.y1; y <= bounds.y2; y += 1) cells.push({ x, y, z });
    }
  }
  return cells;
}

/** Observes exact route/feature cells through the public snapshot seam. */
async function a7IngestCells(adapter, spatial, cells, label) {
  const unique = [...new Map(cells.map((cell) => [`${cell.x},${cell.y},${cell.z}`, cell])).values()];
  let accepted = 0;
  let changedCells = 0;
  let gaps = 0;
  let observations = 0;
  let calls = 0;
  const rejected = [];
  for (let index = 0; index < unique.length; index += 16) {
    const chunk = unique.slice(index, index + 16);
    const snapshot = adapter.captureSnapshot({ sampleCells: chunk });
    observations += snapshot.observations.length;
    const report = await spatial.ingestSnapshot(snapshot);
    calls += 1;
    accepted += report.accepted;
    changedCells += report.changedCells;
    gaps += report.gaps;
    if (!report.ok) rejected.push({ accepted: report.accepted, gaps: report.gaps });
  }
  return { label, requestedCells: unique.length, calls, observations, accepted, changedCells, gaps, rejected };
}

function a7CreateHarness(conn, label) {
  const identity = conn.adapter.readEnvironmentIdentity();
  const directory = join(EVIDENCE_DIR, "a7-spatial");
  mkdirSync(directory, { recursive: true });
  if (a7CreateSpatialMemory === null) throw new Error("A7 spatial module was not loaded");
  const spatial = a7CreateSpatialMemory({
    databasePath: join(directory, `a7-${process.pid}-${Date.now()}-${label}.sqlite`),
    world: {
      worldId: `e4-a7-${label}`,
      generation: "e4-a7-generation-1",
      worldKey: `e4-a7-${label}`,
      adapterWorldIdentity: identity.worldIdentity,
    },
    sourceEpoch: identity.sourceEpoch,
    environmentRevision: identity.environmentRevision,
    adapterOwnerId: identity.ownerId,
  });
  const actionLog = [];
  const wrap = (kind, invoke) => async (request) => {
    const startedAt = performance.now();
    try {
      const result = await invoke(request);
      actionLog.push({
        kind,
        startedAt,
        endedAt: performance.now(),
        actionId: result.actionId,
        status: result.status,
        stopReason: result.stopReason,
        effectsKnown: result.effectsKnown,
        observedOutcome: result.observedOutcome,
        controlState: result.controlState,
        sdkOutcome: result.sdkOutcome,
        summary: result.summary,
        diagnostics: result.diagnostics,
      });
      return result;
    } catch (error) {
      actionLog.push({ kind, startedAt, endedAt: performance.now(), status: "threw", error: String(error) });
      throw error;
    }
  };
  const body = {
    actions: {
      look: wrap("look", (request) => conn.adapter.actions.look(request)),
      moveStep: wrap("moveStep", (request) => conn.adapter.actions.moveStep(request)),
      pressKeys: wrap("pressKeys", (request) => conn.adapter.actions.pressKeys(request)),
      walkWaypoints: wrap("walkWaypoints", (request) =>
        conn.adapter.actions.walkWaypoints(request)
      ),
    },
    captureSnapshot: (options) => conn.adapter.captureSnapshot(options),
    readEnvironmentIdentity: () => conn.adapter.readEnvironmentIdentity(),
  };
  if (a7CreateNavigation === null) throw new Error("A7 navigation module was not loaded");
  const navigation = a7CreateNavigation({ body, spatial, now: () => Date.now() });
  return { identity, spatial, navigation, actionLog };
}

async function a7Teleport(server, conn, pose, label) {
  command(
    server,
    `tp ${conn.username} ${pose.x} ${pose.y} ${pose.z} ${pose.yaw} ${pose.pitch}`
  );
  await waitFor(() => {
    const position = observationValue(conn.adapter.captureSnapshot(), "self.position");
    return (
      position !== null &&
      Math.abs(position.x - pose.x) < 0.75 &&
      Math.abs(position.z - pose.z) < 0.75 &&
      Math.abs(position.y - pose.y) < 0.35
    );
  }, 10_000, label);
  await sleep(800);
}

function a7ActionGaps(actionLog) {
  const gaps = [];
  for (let index = 1; index < actionLog.length; index += 1) {
    const gap = actionLog[index].startedAt - actionLog[index - 1].endedAt;
    if (gap > 0) gaps.push(gap);
  }
  return gaps;
}

function a7SummarizeResult(result, elapsedMs, startFeet, finalFeet, actionLog) {
  const gaps = a7ActionGaps(actionLog);
  const last = result.segments[result.segments.length - 1] ?? null;
  return {
    status: result.status,
    stopReason: result.stopReason,
    arrived: result.status === "ARRIVED",
    elapsedMs: Math.round(elapsedMs),
    startFeet,
    finalFeet,
    lastMeasuredSegment: last === null ? null : last.index,
    segmentCount: result.segments.length,
    actionCount: result.actions.length,
    actionTrace: actionLog,
    actionStatuses: result.actions.reduce((counts, action) => {
      counts[action.status] = (counts[action.status] ?? 0) + 1;
      return counts;
    }, {}),
    actionGapsMs: gaps.map((gap) => Math.round(gap)),
    maxActionGapMs: gaps.length === 0 ? null : Math.round(Math.max(...gaps)),
    segments: result.segments.map((segment) => ({
      index: segment.index,
      kind: segment.kind,
      from: segment.from,
      expectedTo: segment.expectedTo,
      measuredTo: segment.measuredTo,
      actionStatuses: segment.actionStatuses,
      stopReason: segment.stopReason,
      movedHorizontal: segment.movedHorizontal,
      deviation: segment.deviation,
    })),
    searchRuns: result.evidence.spatialSearchRuns,
    budgetUsed: result.budget.used,
    progress: result.progress,
    diagnostics: result.diagnostics,
    summary: result.summary,
  };
}

/** Read-only L5.4 window: shows which exact cells the spatial owner holds. */
async function a7ReadCellWindow(harness, bounds) {
  const spatialScope = harness.spatial.createScope(harness.identity.dimension);
  const context = {
    scope: { type: "world", worldId: harness.identity.worldIdentity },
    spatialScope,
  };
  const read = await harness.spatial.readWindow(
    {
      scope: spatialScope,
      target: {
        kind: "metric-window",
        bounds: {
          kind: "bounds-3d",
          frameRef: spatialScope.frameRef,
          min: bounds.min,
          max: bounds.max,
        },
      },
      fields: ["occupancy", "material"],
      limits: {
        maxElements: 1_000,
        maxPartitions: 64,
        maxSnapshotBytes: 1_000_000,
        maxResultBytes: 1_000_000,
        timeoutMs: 5_000,
      },
    },
    context
  );
  return {
    coverage: read.snapshot.coverage,
    partitions: (read.snapshot.partitions ?? []).map((partition) => ({
      state: partition.state,
      elementCount: partition.elementCount,
    })),
    elements: read.snapshot.elements.map((element) => ({
      coordinates: element.coordinates,
      state: element.state,
      material: element.material,
    })),
  };
}

async function a7DebugRouteSearch(harness, testCase, result) {
  const feet = result.lastMeasure?.feet ?? result.lastPosition;
  if (feet === null || feet === undefined) return null;
  try {
    const search = await harness.spatial.searchRouteCandidate({
      dim: harness.identity.dimension,
      target: testCase.target,
      body: { feet, width: 0.6, height: 1.8, pose: "standing" },
      rules: a7NavigationRules(),
      arrival: { kind: "near", radius: 0.75 },
      goalMetric: "horizontal",
      allowed: testCase.allowedModes,
      budget: {
        maxNodes: 2048,
        maxEdges: 16_384,
        maxSurfaceReads: 16_384,
        maxSections: 128,
        maxRoutePoints: 256,
        maxBoundaries: 64,
        maxSearchMs: 5_000,
      },
      clock: () => Date.now(),
    });
    return {
      status: search.status,
      reason: search.reason,
      from: search.from,
      target: search.target,
      pointCount: search.points.length,
      transitions: search.transitions.slice(0, 12),
      boundaries: search.boundaries.slice(0, 8),
      unavailableSections: search.unavailableSections.length,
      stats: search.stats,
    };
  } catch (error) {
    return { error: String(error) };
  }
}

async function a7RunTravelCase(server, name, testCase, details) {
  const conn = makeConnection();
  await conn.adapter.initialize();
  await sleep(500);
  const harness = a7CreateHarness(conn, name);
  try {
    await harness.spatial.initialize();
    await a7Teleport(server, conn, testCase.start, `${name} start pose`);
    const evidenceReport = await a7IngestCells(
      conn.adapter,
      harness.spatial,
      a7CellGrid(testCase.cells),
      name
    );
    if (testCase.cells2 !== undefined) {
      evidenceReport.second = await a7IngestCells(
        conn.adapter,
        harness.spatial,
        a7CellGrid(testCase.cells2),
        `${name}-turn`
      );
    }
    const start = observationValue(conn.adapter.captureSnapshot(), "self.position");
    const startedAt = performance.now();
    const result = await harness.navigation.travelTo({
      delegationId: `a7-${name}-${Date.now()}`,
      target: { kind: "cell", position: testCase.target },
      arrival: { kind: "near", radius: 0.75, metric: "horizontal" },
      targetSource: { kind: "e2e-a7-navigation" },
      allowedModes: testCase.allowedModes,
      budget: {
        maxWallTimeMs: 60_000,
        maxDistance: 256,
        maxSegments: 64,
        maxActions: 256,
        maxVerifications: 512,
        // Longer than the 5s per-action cap so a rolling walk that reaches
        // that cap ends as time_limit (continuable), not an action timeout;
        // 8000 is the maximum moveStep accepts.
        perSegmentTimeoutMs: 8_000,
      },
    });
    const elapsedMs = performance.now() - startedAt;
    const immediateFeet = observationValue(conn.adapter.captureSnapshot(), "self.position");
    // A drop/landing may still be settling when navigation measures; record
    // the settled stance separately from the navigation-owned measurement.
    await sleep(1_500);
    const finalFeet = observationValue(conn.adapter.captureSnapshot(), "self.position");
    const summary = a7SummarizeResult(result, elapsedMs, start, finalFeet, harness.actionLog);
    summary.case = name;
    summary.ingest = evidenceReport;
    summary.immediateFeet = immediateFeet;
    summary.routeSearchDebug = await a7DebugRouteSearch(harness, testCase, result);
    if (testCase.window !== undefined) {
      summary.cellWindow = await a7ReadCellWindow(harness, testCase.window);
    }
    if (testCase.probeTransition !== undefined) {
      const probe = testCase.probeTransition;
      try {
        const verdict = await harness.spatial.verifyRouteTransition({
          dim: harness.identity.dimension,
          kind: probe.kind,
          from: probe.from,
          to: probe.to,
          body: { feet: probe.from, width: 0.6, height: 1.8, pose: "standing" },
          rules: a7NavigationRules(),
          clock: () => Date.now(),
        });
        summary.transitionDebug = {
          status: verdict.status,
          reasons: verdict.reasons.map((reason) => ({
            kind: reason.kind,
            detail: reason.detail,
            cells: reason.cells,
          })),
          dependencies: verdict.dependencies,
        };
      } catch (error) {
        summary.transitionDebug = { error: String(error) };
      }
    }
    for (const action of summary.actionTrace) {
      if (action.sdkOutcome === "threw" || action.status === "unknown") {
        console.log(
          `A7 raw action [${name}] ${action.kind}: ${action.summary} diagnostics=${JSON.stringify(action.diagnostics)}`
        );
      }
    }
    details.case = summary;
    return summary;
  } finally {
    await harness.spatial.close().catch(() => {});
  }
}

const A7_ONLY = process.env.B03_A7_ONLY === "1";

/** A navigation case passes only on a measured ARRIVED, never on a stop. */
async function a7RequireArrival(server, name, testCase, details) {
  const summary = await a7RunTravelCase(server, name, testCase, details);
  a7Navigation.cases.push(summary);
  const final =
    summary.finalFeet === null
      ? "unreadable"
      : `${summary.finalFeet.x.toFixed(2)},${summary.finalFeet.y.toFixed(2)},${summary.finalFeet.z.toFixed(2)}`;
  assert.equal(
    summary.arrived,
    true,
    `${name} must record a measured ARRIVED; got ${summary.status}/${summary.stopReason} final=${final}`
  );
  return summary;
}

async function scenario(name, body, level = "E4") {
  if (A7_ONLY && !name.startsWith("a7-")) {
    console.log(`SKIP ${name}`);
    return;
  }
  const record = { name, result: "PASS", level, details: {} };
  try {
    await body(record.details);
    console.log(`PASS ${name}`);
  } catch (error) {
    record.result = "FAIL";
    record.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    failures.push(record);
    console.error(`FAIL ${name}: ${record.error}`);
  } finally {
    await closeOpenAdapters();
  }
  evidence.scenarios.push(record);
}

function contractArtifactInfo() {
  const installed = JSON.parse(
    readFileSync(
      join(PROJECT, "node_modules", "@ludensagent", "cognitive-resources", "package.json"),
      "utf8"
    )
  );
  const manifestPath = join(
    PROJECT,
    "..",
    "_b02-contracts-build",
    "contract-artifacts.json"
  );
  let artifact = null;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    artifact = {
      commit: manifest.ludensCommit,
      packages: manifest.packages,
    };
  } catch {
    artifact = null;
  }
  return { installedVersion: installed.version, artifact };
}

const B05_GAMEPLAY_WRITES = new Set([
  "position",
  "look",
  "position_look",
  "flying",
  "block_dig",
  "block_place",
  "use_item",
  "use_entity",
  "arm_animation",
  "entity_action",
  "held_item_slot",
  "window_click",
  "set_creative_slot",
]);
const B05_ACTION_WRITES = new Set([
  "block_dig",
  "block_place",
  "use_item",
  "use_entity",
  "arm_animation",
  "entity_action",
  "held_item_slot",
  "window_click",
  "set_creative_slot",
]);

function b05ActionWrites(stats) {
  return stats.writes.filter((write) => B05_ACTION_WRITES.has(write.name));
}

function b05GameplayWrites(stats) {
  return stats.writes.filter((write) => B05_GAMEPLAY_WRITES.has(write.name));
}

function blockAtName(bot, position) {
  return bot.blockAt(new Vec3(position.x, position.y, position.z))?.name ?? null;
}

function blockAtProperties(bot, position) {
  const block = bot.blockAt(new Vec3(position.x, position.y, position.z));
  return block?.getProperties?.() ?? null;
}

async function b05Workspace(conn, dx, dz) {
  const base = observationValue(conn.adapter.captureSnapshot(), "self.position");
  assert.ok(base !== null, "the body position must be observable");
  const x = Math.floor(base.x) + dx;
  const y = Math.floor(base.y);
  const z = Math.floor(base.z) + dz;
  command(server, `tp ${conn.username} ${x + 0.5} ${y} ${z + 0.5} 0 0`);
  await sleep(700);
  const after = observationValue(conn.adapter.captureSnapshot(), "self.position");
  assert.ok(after !== null, "the teleported body position must be observable");
  return { x: Math.floor(after.x), y: Math.floor(after.y), z: Math.floor(after.z) };
}

async function b05WaitForBlock(bot, position, name, label) {
  await waitFor(
    () => blockAtName(bot, position) === name,
    5_000,
    `${label} (${position.x},${position.y},${position.z}) to become ${name}`
  );
}

async function b05WaitForItem(bot, name, label) {
  await waitFor(
    () => bot.inventory.items().some((item) => item.name === name),
    5_000,
    label
  );
}

function b05ItemCount(bot, name) {
  return bot.inventory.items()
    .filter((item) => item.name === name)
    .reduce((total, item) => total + item.count, 0);
}

function b05Position(snapshot) {
  const value = observationValue(snapshot, "self.position");
  assert.ok(value !== null, "self.position must be observed");
  return value;
}

const server = await startServer();
evidence.command = "npm run test:e4";
evidence.environment.serverLog = join(EVIDENCE_DIR, "server-e4.log");
try {
  evidence.environment.ludensContracts = contractArtifactInfo();
} catch {
  evidence.environment.ludensContracts = null;
}
const reportedVersion = server.output().match(/Starting minecraft server version (\S+)/);
evidence.environment.serverVersion = reportedVersion?.[1] ?? "unknown";
console.log(`[client] server ready (${String(evidence.environment.serverVersion)})`);
// Remove tagged test entities left by an interrupted previous run. They can
// otherwise stand inside a later scenario's cursor ray.
command(server, "kill @e[tag=ludens_b05_hit]");
command(server, "kill @e[type=minecraft:villager]");
command(server, "kill @e[type=minecraft:cow]");
command(server, "kill @e[type=minecraft:item]");

try {
  await scenario("first-spawn-and-dual-view", async (details) => {
    const conn = makeConnection();
    const started = performance.now();
    await conn.adapter.initialize();
    const latencyMs = Math.round(performance.now() - started);

    const identity = conn.adapter.readEnvironmentIdentity();
    assert.deepEqual(identity.gameVersion, { scheme: "minecraft-java", value: "1.20.1" });
    assert.equal(identity.serverIdentity, `${HOST}:${PORT}`);
    assert.equal(identity.worldIdentity, `${HOST}:${PORT}`);
    assert.equal(identity.dimension, "overworld");
    assert.equal(identity.sourceEpoch, 1);
    assert.equal(
      identity.environmentRevision,
      `minecraft-env:1:ready:overworld:${HOST}:${PORT}`
    );
    assert.equal(conn.calls.length, 1);
    assert.equal(conn.statsList[0].botVersion, "1.20.1");

    await conn.adapter.initialize();
    assert.equal(conn.calls.length, 1, "a ready owner must not create another connection");

    const l4 = conn.adapter.getSkillAdapterPort({ portId: "e4-port", scopeId: "e4-scope" });
    const online = await l4.getEnvironment();
    assert.equal(online.adapterId, "minecraft-mineflayer");
    assert.equal(online.environmentRevision, identity.environmentRevision);

    const shutdownStarted = performance.now();
    await conn.adapter.shutdown();
    const shutdownLatencyMs = Math.round(performance.now() - shutdownStarted);
    const ended = conn.adapter.readEnvironmentIdentity();
    const offline = await l4.getEnvironment();
    assert.equal(ended.sourceEpoch, 2);
    assert.equal(ended.dimension, "unknown");
    assert.equal(ended.environmentRevision, `minecraft-env:2:ended:unknown:${HOST}:${PORT}`);
    assert.equal(offline.environmentRevision, ended.environmentRevision);
    assert.equal(conn.calls.length, 1);
    assert.equal(conn.statsList[0].endedAt.length >= 1, true);

    details.initializeLatencyMs = latencyMs;
    details.shutdownLatencyMs = shutdownLatencyMs;
    details.onlineIdentity = identity;
    details.offlineIdentity = ended;
    details.onlineSnapshot = online;
    details.offlineSnapshot = offline;
    details.connectionCalls = conn.calls.length;
    details.sdkEndObserved = conn.statsList[0].endedAt.length;
    details.username = conn.username;
  });

  await scenario("kicked-before-spawn-with-late-end", async (details) => {
    command(server, "whitelist on");
    await sleep(300);

    const conn = makeConnection();
    const started = performance.now();
    let failure = null;
    try {
      await conn.adapter.initialize();
    } catch (error) {
      failure = error;
    }
    const latencyMs = Math.round(performance.now() - started);

    assert.ok(failure instanceof MinecraftAdapterError, `expected an adapter error, got ${String(failure)}`);
    assert.equal(failure.code, "kicked");
    const firstMessage = failure.message;

    await waitFor(
      () => conn.statsList[0].endedAt.length > 0,
      5_000,
      "the SDK's late end after the whitelist kick"
    );
    const late = await conn.adapter.initialize().catch((error) => error);
    assert.ok(late instanceof MinecraftAdapterError);
    assert.equal(late.code, "closed");
    assert.match(late.message, new RegExp(firstMessage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const identity = conn.adapter.readEnvironmentIdentity();
    assert.equal(identity.sourceEpoch, 2);
    assert.equal(identity.dimension, "unknown");
    assert.equal(conn.calls.length, 1);
    await conn.adapter.shutdown();

    command(server, "whitelist off");
    await sleep(300);

    details.initializeLatencyMs = latencyMs;
    details.firstCode = failure.code;
    details.firstMessage = firstMessage;
    details.lateInitializeCode = late.code;
    details.lateInitializeMessage = late.message;
    details.identityAfterKick = identity;
    details.connectionCalls = conn.calls.length;
    details.kickedAt = conn.statsList[0].kickedAt;
    details.endedAt = conn.statsList[0].endedAt;
    details.username = conn.username;
  });

  await scenario("initialize-timeout-against-stalled-socket", async (details) => {
    const sockets = new Set();
    let accepts = 0;
    const stall = createServer((socket) => {
      accepts += 1;
      sockets.add(socket);
      // Drain the handshake bytes so the server observes the later FIN.
      socket.resume();
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
    });
    await new Promise((resolveListen) => stall.listen(0, HOST, resolveListen));
    const address = stall.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    try {
      const conn = makeConnection(
        { initializeTimeoutMs: 500, closeTimeoutMs: 2_000 },
        { port }
      );
      const started = performance.now();
      const failure = await conn.adapter.initialize().catch((error) => error);
      const latencyMs = Math.round(performance.now() - started);

      assert.ok(failure instanceof MinecraftAdapterError);
      assert.equal(failure.code, "initialize_timeout");
      assert.ok(latencyMs < 5_000);

      const identity = conn.adapter.readEnvironmentIdentity();
      assert.equal(identity.sourceEpoch, 2);
      assert.equal(identity.dimension, "unknown");
      assert.equal(identity.serverIdentity, `${HOST}:${port}`);

      await waitFor(
        () => conn.statsList[0].endedAt.length > 0 || sockets.size === 0,
        5_000,
        "the timed-out connection to close"
      );
      await sleep(2_500);
      assert.equal(conn.calls.length, 1);
      assert.equal(accepts, 1);
      await conn.adapter.shutdown();
      await waitFor(() => sockets.size === 0, 2_000, "the stalled server socket to close").catch(
        () => {}
      );

      details.endpoint = "stalled TCP listener (no Minecraft handshake)";
      details.timeoutMs = 500;
      details.latencyMs = latencyMs;
      details.firstCode = failure.code;
      details.identity = identity;
      details.connectionCalls = conn.calls.length;
      details.acceptedSockets = accepts;
      details.socketClosed = sockets.size === 0;
      details.sdkEndObserved = conn.statsList[0].endedAt.length;
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolveClose) => stall.close(resolveClose));
    }
  });

  await scenario("unexpected-end-and-no-reconnect", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    const ready = conn.adapter.readEnvironmentIdentity();
    assert.equal(ready.sourceEpoch, 1);
    const joined = new RegExp(`${escapeRegExp(conn.username)} joined the game`, "g");
    const joinsBefore = serverMatchCount(server, joined);

    command(server, `kick ${conn.username}`);
    await waitFor(
      () => conn.adapter.readEnvironmentIdentity().sourceEpoch === 2,
      5_000,
      "source epoch rotation after the server kick"
    );
    await waitFor(() => conn.statsList[0].endedAt.length > 0, 5_000, "SDK end after the server kick");

    const rejected = await conn.adapter.initialize().catch((error) => error);
    assert.ok(rejected instanceof MinecraftAdapterError);
    assert.equal(rejected.code, "closed");
    assert.equal(conn.calls.length, 1);

    // The legacy SDK reconnects after 2s. Waiting past that window proves the
    // adapter itself schedules no reconnect.
    await sleep(2_500);
    const joinsAfter = serverMatchCount(server, joined);
    assert.equal(conn.calls.length, 1);
    assert.equal(joinsAfter, joinsBefore);
    await conn.adapter.shutdown();

    const ended = conn.adapter.readEnvironmentIdentity();
    assert.equal(ended.sourceEpoch, 2);
    assert.equal(ended.dimension, "unknown");

    details.readyIdentity = ready;
    details.endedIdentity = ended;
    details.rejectedCode = rejected.code;
    details.rejectedMessage = rejected.message;
    details.connectionCalls = conn.calls.length;
    details.serverJoinsBefore = joinsBefore;
    details.serverJoinsAfterWait = joinsAfter;
    details.waitedMs = 2_500;
    details.username = conn.username;
  });

  await scenario("owner-shutdown-confirms-real-end", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    const left = new RegExp(`${escapeRegExp(conn.username)} left the game`, "g");
    const leftBefore = serverMatchCount(server, left);

    const started = performance.now();
    await conn.adapter.shutdown();
    const latencyMs = Math.round(performance.now() - started);
    await waitFor(
      () => serverMatchCount(server, left) > leftBefore,
      5_000,
      "server-side leave confirmation"
    );

    const ended = conn.adapter.readEnvironmentIdentity();
    assert.equal(ended.sourceEpoch, 2);
    assert.equal(conn.calls.length, 1);
    assert.equal(conn.statsList[0].endedAt.length >= 1, true);

    details.shutdownLatencyMs = latencyMs;
    details.endedIdentity = ended;
    details.connectionCalls = conn.calls.length;
    details.sdkEndObserved = conn.statsList[0].endedAt.length;
    details.serverLeaveObserved = serverMatchCount(server, left) - leftBefore;
    details.username = conn.username;
  });

  await scenario("dimension-change-rotates-epoch-without-reconnect", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    const before = conn.adapter.readEnvironmentIdentity();
    assert.equal(before.sourceEpoch, 1);
    assert.equal(before.dimension, "overworld");

    command(server, `execute in minecraft:the_nether run tp ${conn.username} 0 64 0`);
    await waitFor(
      () => conn.adapter.readEnvironmentIdentity().dimension === "the_nether",
      10_000,
      "the observed dimension change"
    );

    const after = conn.adapter.readEnvironmentIdentity();
    assert.equal(after.sourceEpoch, 2);
    assert.equal(
      after.environmentRevision,
      `minecraft-env:2:ready:the_nether:${HOST}:${PORT}`
    );
    assert.equal(conn.calls.length, 1);

    await conn.adapter.shutdown();
    const ended = conn.adapter.readEnvironmentIdentity();
    assert.equal(ended.sourceEpoch, 3);
    assert.equal(ended.dimension, "unknown");

    details.before = before;
    details.after = after;
    details.ended = ended;
    details.connectionCalls = conn.calls.length;
    details.username = conn.username;
  });

  await scenario("death-does-not-request-respawn", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    const stats = conn.statsList[0];

    command(server, `kill ${conn.username}`);
    await waitFor(() => stats.deaths > 0, 5_000, "the player death");
    await sleep(1_500);

    assert.equal(stats.respawnCalls, 0);
    assert.equal(stats.respawnEvents, 0);
    assert.equal(stats.respawnCommands.length, 0);
    const identity = conn.adapter.readEnvironmentIdentity();
    assert.equal(identity.sourceEpoch, 1);
    assert.equal(identity.dimension, "overworld");
    await conn.adapter.initialize();
    assert.equal(conn.calls.length, 1);

    await conn.adapter.shutdown();
    assert.equal(conn.calls.length, 1);

    details.healthAfterDeath = conn.bots[0]?.health;
    details.deathEvents = stats.deaths;
    details.respawnCalls = stats.respawnCalls;
    details.respawnEvents = stats.respawnEvents;
    details.respawnCommands = stats.respawnCommands;
    details.clientCommands = stats.clientCommands;
    details.identity = identity;
    details.connectionCalls = conn.calls.length;
    details.username = conn.username;
  });

  await scenario("late-events-from-retired-connection-do-not-affect-replacement", async (details) => {
    const first = makeConnection();
    await first.adapter.initialize();
    const firstReady = first.adapter.readEnvironmentIdentity();
    const firstBot = first.bots[0];
    await first.adapter.shutdown();
    const firstEnded = first.adapter.readEnvironmentIdentity();

    const second = makeConnection();
    await second.adapter.initialize();
    const secondReady = second.adapter.readEnvironmentIdentity();
    assert.notEqual(second.username, first.username);

    // Real Mineflayer bots, already ended. Late end/kick/error events must not
    // change the replacement owner or revive the first one.
    firstBot.emit("end", "late");
    firstBot.emit("kicked", "late");
    firstBot.emit("error", new Error("late error"));
    await sleep(250);

    assert.deepEqual(second.adapter.readEnvironmentIdentity(), secondReady);
    assert.deepEqual(first.adapter.readEnvironmentIdentity(), firstEnded);
    assert.equal(first.calls.length, 1);
    assert.equal(second.calls.length, 1);

    await second.adapter.shutdown();
    details.firstReady = firstReady;
    details.firstEnded = firstEnded;
    details.secondReady = secondReady;
    details.secondEnded = second.adapter.readEnvironmentIdentity();
    details.connectionCalls = { first: first.calls.length, second: second.calls.length };
    details.usernames = { first: first.username, second: second.username };
    details.lateEvents = ["end", "kicked", "error"];
  });

  await scenario("b04-first-snapshot-and-clock", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(1_000);

    const snapshot = conn.adapter.captureSnapshot();
    assert.match(
      snapshot.captureId,
      /^minecraft-mineflayer:[0-9a-f-]{36}:1:\d+:\d+$/
    );
    assert.equal(observationValue(snapshot, "environment.game_version"), "1.20.1");
    assert.equal(
      observationValue(snapshot, "environment.game_version_source"),
      "observed"
    );
    assert.equal(observationValue(snapshot, "environment.dimension"), "overworld");
    const position = observationValue(snapshot, "self.position");
    assert.ok(
      position !== null &&
        [position.x, position.y, position.z].every((value) => Number.isFinite(value))
    );
    assert.equal(typeof observationValue(snapshot, "self.health"), "number");
    assert.equal(typeof observationValue(snapshot, "self.food"), "number");
    assert.ok(snapshot.observations.length <= 200);
    assert.equal(
      snapshot.observations.every((entry) => typeof entry.evidenceRef === "string"),
      true
    );
    assert.equal(
      snapshot.observations.every(
        (entry) => entry.observedAt === snapshot.capturedAt
      ),
      true
    );
    assert.equal(
      snapshot.observations.every((entry) => entry.evidenceRef === entry.key),
      true
    );
    assert.equal(
      new Set(snapshot.observations.map((entry) => entry.evidenceRef)).size,
      snapshot.observations.length
    );

    const firstClock = conn.adapter.sampleGameClock();
    await sleep(1_200);
    const secondClock = conn.adapter.sampleGameClock();
    assert.equal(firstClock.continuity, "baseline");
    assert.equal(secondClock.continuity, "continuous");
    assert.ok(firstClock.worldAgeTicks !== null);
    assert.ok(secondClock.worldAgeTicks !== null);
    assert.ok(secondClock.tickDelta !== null && secondClock.tickDelta > 0);
    assert.ok(
      secondClock.observedTicksSinceBaseline !== null &&
        secondClock.observedTicksSinceBaseline > 0
    );
    assert.ok(secondClock.sampledAt - firstClock.sampledAt >= 1_000);
    assert.ok(
      secondClock.tickDelta < secondClock.sampledAt - firstClock.sampledAt,
      "game ticks must not be wall-clock milliseconds"
    );
    assert.ok(firstClock.dayTime !== null && secondClock.dayTime !== null);
    assert.notEqual(firstClock.dayTime, secondClock.dayTime);
    assert.equal(firstClock.serverPause, "unknown");
    assert.equal(secondClock.serverPause, "unknown");

    details.snapshot = {
      captureId: snapshot.captureId,
      capturedAt: snapshot.capturedAt,
      completeness: snapshot.completeness,
      observationCount: snapshot.observations.length,
      dimension: observationValue(snapshot, "environment.dimension"),
      gameVersion: observationValue(snapshot, "environment.game_version"),
      gameVersionSource: observationValue(
        snapshot,
        "environment.game_version_source"
      ),
      position,
      health: observationValue(snapshot, "self.health"),
      food: observationValue(snapshot, "self.food"),
      oxygen: observationValue(snapshot, "self.oxygen"),
      originCounts: snapshot.observations.reduce((counts, entry) => {
        counts[entry.origin] = (counts[entry.origin] ?? 0) + 1;
        return counts;
      }, {}),
    };
    details.clock = { first: firstClock, second: secondClock };
    details.username = conn.username;
  });

  await scenario("b04-raycast-occlusion-and-entity-events", async (details) => {
    const conn = makeConnection();
    const events = [];
    await conn.adapter.eventSource.subscribe((raw) => events.push(raw));
    await conn.adapter.initialize();
    await sleep(800);

    const base = conn.adapter.captureSnapshot();
    const position = observationValue(base, "self.position");
    assert.ok(position !== null);
    const x = Math.floor(position.x);
    const y = Math.floor(position.y);
    const z = Math.floor(position.z);
    const directions = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];
    const wallCells = directions.flatMap(([dx, dz]) => [
      new Vec3(x + dx * 2, y, z + dz * 2),
      new Vec3(x + dx * 2, y + 1, z + dz * 2),
    ]);
    const originalBlocks = wallCells.map(
      (cell) => conn.bots[0].blockAt(cell)?.name ?? "air"
    );
    const eventTag = "ludens_b04_raycast";
    const farTag = "ludens_b04_raycast_far";
    const ourVillager = (event) =>
      event.facts?.type === "entity.spawned" &&
      event.facts.entity?.name === "villager" &&
      event.facts.entity.position !== null &&
      Math.abs(event.facts.entity.position.x - (x + 0.5)) < 6 &&
      Math.abs(event.facts.entity.position.z - (z + 0.5)) < 6;

    try {
      command(server, `tp ${conn.username} ${x + 0.5} ${y} ${z + 0.5} 0 5`);
      await sleep(500);
      const afterTeleport = conn.adapter.captureSnapshot();

      for (const [dx, dz] of directions) {
        command(
          server,
          `setblock ${x + dx * 2} ${y} ${z + dz * 2} minecraft:stone`
        );
        command(
          server,
          `setblock ${x + dx * 2} ${y + 1} ${z + dz * 2} minecraft:stone`
        );
        command(
          server,
          `summon minecraft:villager ${x + 0.5 + dx * 3.5} ${y} ${z + 0.5 + dz * 3.5} {NoAI:1b,NoGravity:1b,Silent:1b,PersistenceRequired:1b,Tags:["${eventTag}"]}`
        );
      }
      await waitFor(
        () =>
          wallCells.every(
            (cell) => conn.bots[0].blockAt(cell)?.name === "stone"
          ),
        5_000,
        "the four walls"
      );
      await waitFor(
        () => events.filter(ourVillager).length >= 4,
        5_000,
        "the four tagged villagers"
      );
      const spawnedIds = new Set(
        events.filter(ourVillager).map((event) => event.facts.entity.entityId)
      );

      const blocked = conn.adapter.captureSnapshot();
      const blockedTarget = observationValue(blocked, "view.target_block");
      details.debug = {
        basePosition: position,
        afterTeleportPosition: observationValue(afterTeleport, "self.position"),
        yaw: observationValue(afterTeleport, "self.yaw"),
        pitch: observationValue(afterTeleport, "self.pitch"),
        blockedTarget,
        blockedTargetType: observation(blocked, "view.target_block")?.value?.type,
        blockedTargetStatus: observation(blocked, "view.target_block")?.status,
        supportBlock: observationValue(blocked, "world.support_block"),
        bodyCell: observationValue(blocked, "world.body_cell_block"),
        botCursor: conn.bots[0].blockAtCursor(4)?.name,
        botEntityCursor: conn.bots[0].entityAtCursor(4)?.name,
        botEye: conn.bots[0].entity.position.offset(0, conn.bots[0].entity.eyeHeight, 0),
        botYaw: conn.bots[0].entity.yaw,
        botPitch: conn.bots[0].entity.pitch,
      };
      assert.equal(blockedTarget?.name, "stone");
      assert.equal(observationValue(blocked, "view.target_entity"), "none");
      const nearbyVillager = blocked.observations.find(
        (entry) =>
          entry.key.endsWith(".name") &&
          entry.value?.value === "villager" &&
          entry.subject.kind === "entity" &&
          spawnedIds.has(entry.subject.entityId)
      );
      assert.ok(
        nearbyVillager,
        "a summoned villager must be sampled as a local entity"
      );
      assert.equal(nearbyVillager.origin, "local_sensor");
      const spawned = events.find(
        (event) =>
          event.facts?.type === "entity.spawned" &&
          event.facts.entity?.name === "villager" &&
          spawnedIds.has(event.facts.entity.entityId)
      );
      assert.ok(spawned, "entity.spawned must be emitted for a summoned villager");

      for (const [dx, dz] of directions) {
        command(
          server,
          `setblock ${x + dx * 2} ${y} ${z + dz * 2} minecraft:air`
        );
        command(
          server,
          `setblock ${x + dx * 2} ${y + 1} ${z + dz * 2} minecraft:air`
        );
      }
      await waitFor(
        () =>
          wallCells.every(
            (cell) => conn.bots[0].blockAt(cell)?.name === "air"
          ),
        5_000,
        "the walls to be removed"
      );
      await waitFor(
        () => conn.bots[0].entityAtCursor(4)?.name === "villager",
        8_000,
        "a villager under the cursor"
      );
      const clear = conn.adapter.captureSnapshot();
      assert.equal(
        observationValue(clear, "view.target_entity")?.name,
        "villager"
      );

      command(server, `kill @e[type=minecraft:villager,tag=${eventTag}]`);
      await waitFor(
        () =>
          events.some(
            (event) =>
              event.facts?.type === "entity.removed" &&
              spawnedIds.has(event.facts.entity.entityId)
          ),
        5_000,
        "the tagged villager removal event"
      );

      const afterRemoval = conn.adapter.captureSnapshot();
      assert.equal(
        afterRemoval.observations.some(
          (entry) =>
            entry.key.endsWith(".name") &&
            entry.subject.kind === "entity" &&
            spawnedIds.has(entry.subject.entityId)
        ),
        false,
        "removed villagers must not remain in the entity sample"
      );

      command(
        server,
        `summon minecraft:villager ${x + 0.5} ${y} ${z + 20} {NoAI:1b,NoGravity:1b,Silent:1b,PersistenceRequired:1b,Tags:["${farTag}"]}`
      );
      await waitFor(
        () =>
          Object.values(conn.bots[0].entities).some(
            (entity) =>
              entity?.name === "villager" &&
              entity.position !== undefined &&
              Math.abs(entity.position.x - (x + 0.5)) < 0.5 &&
              Math.abs(entity.position.z - (z + 20.5)) < 0.5
          ),
        5_000,
        "the far villager in the client entity collection"
      );
      const farTracked = true;
      const farSnapshot = conn.adapter.captureSnapshot();
      const farSampled = farSnapshot.observations.some(
        (entry) =>
          entry.key.endsWith(".position") &&
          entry.subject.kind === "entity" &&
          entry.value?.value !== null &&
          typeof entry.value?.value === "object" &&
          Math.abs(entry.value.value.x - (x + 0.5)) < 0.5 &&
          Math.abs(entry.value.value.z - (z + 20.5)) < 0.5
      );
      assert.equal(
        farSampled,
        false,
        "entities beyond the radius must not be sampled"
      );

      details.blocked = {
        targetBlock: blockedTarget,
        targetEntity: observationValue(blocked, "view.target_entity"),
        nearbyEntityOrigin: nearbyVillager.origin,
        entitySpawned: spawned,
      };
      details.clear = {
        targetEntity: observationValue(clear, "view.target_entity"),
        targetBlock: observationValue(clear, "view.target_block"),
        targetEntityStatus: observation(clear, "view.target_entity")?.status,
      };
      details.entityRemoved = events.filter(
        (event) =>
          event.facts?.type === "entity.removed" &&
          spawnedIds.has(event.facts.entity.entityId)
      );
      details.afterRemovalVillagerSampled = false;
      details.radiusBoundary = { farTracked, farSampled };
      details.username = conn.username;
    } finally {
      for (let index = 0; index < wallCells.length; index += 1) {
        const cell = wallCells[index];
        command(
          server,
          `setblock ${cell.x} ${cell.y} ${cell.z} ${originalBlocks[index]}`
        );
      }
      command(server, `kill @e[type=minecraft:villager,tag=${eventTag}]`);
      command(server, `kill @e[type=minecraft:villager,tag=${farTag}]`);
    }
  });

  await scenario("b04-health-and-death-events", async (details) => {
    const conn = makeConnection();
    const events = [];
    await conn.adapter.eventSource.subscribe((raw) => events.push(raw));
    await conn.adapter.initialize();
    await sleep(500);

    command(server, `effect give ${conn.username} minecraft:poison 8 1`);
    await waitFor(
      () =>
        events.some(
          (event) =>
            event.facts?.type === "player.health_changed" &&
            typeof event.facts.health === "number" &&
            event.facts.health < 20
        ),
      5_000,
      "the health change event"
    );
    const hurt = conn.adapter.captureSnapshot();
    const hurtHealth = observationValue(hurt, "self.health");
    assert.ok(typeof hurtHealth === "number" && hurtHealth > 0 && hurtHealth < 20);

    command(server, `kill ${conn.username}`);
    await waitFor(
      () => events.some((event) => event.facts?.type === "player.death"),
      5_000,
      "the death event"
    );
    await sleep(300);
    const dead = conn.adapter.captureSnapshot();
    assert.equal(observationValue(dead, "self.alive"), false);
    assert.equal(observationValue(dead, "self.health"), 0);
    assert.equal(conn.statsList[0].respawnCalls, 0);
    assert.equal(conn.statsList[0].respawnEvents, 0);

    details.healthChanged = events.filter(
      (event) => event.facts?.type === "player.health_changed"
    );
    details.death = events.filter((event) => event.facts?.type === "player.death");
    details.snapshotAfterHurt = { health: hurtHealth };
    details.snapshotAfterDeath = {
      health: observationValue(dead, "self.health"),
      alive: observationValue(dead, "self.alive"),
    };
    details.respawnCalls = conn.statsList[0].respawnCalls;
    details.respawnEvents = conn.statsList[0].respawnEvents;
    details.username = conn.username;
  });

  await scenario("b04-dimension-event-epoch-handover", async (details) => {
    const conn = makeConnection();
    const events = [];
    await conn.adapter.eventSource.subscribe((raw) => events.push(raw));
    await conn.adapter.initialize();
    const before = conn.adapter.readEnvironmentIdentity();
    assert.equal(before.dimension, "overworld");

    command(server, `execute in minecraft:the_nether run tp ${conn.username} 0 64 0`);
    await waitFor(
      () => events.some((event) => event.facts?.type === "connection.dimension_changed"),
      10_000,
      "the dimension event"
    );
    const dimensionEvent = events.find(
      (event) => event.facts?.type === "connection.dimension_changed"
    );
    const after = conn.adapter.readEnvironmentIdentity();
    assert.equal(after.dimension, "the_nether");
    assert.equal(after.sourceEpoch, before.sourceEpoch + 1);
    assert.match(dimensionEvent.sourceEpoch, /:epoch:2$/);
    assert.equal(dimensionEvent.sequence, 1);
    assert.equal(
      conn.adapter.eventSource.capabilities.sourceEpoch,
      dimensionEvent.sourceEpoch
    );
    const snapshot = conn.adapter.captureSnapshot();
    assert.equal(observationValue(snapshot, "environment.dimension"), "the_nether");

    details.before = before;
    details.after = after;
    details.dimensionEvent = dimensionEvent;
    details.snapshotDimension = observationValue(snapshot, "environment.dimension");
    details.oldEpochRejection =
      "E1: test/event-source.test.ts createSessionEventBinding stale_epoch";
    details.username = conn.username;
  });

  await scenario("b04-disconnect-new-source-isolation", async (details) => {
    const first = makeConnection();
    const firstEvents = [];
    await first.adapter.eventSource.subscribe((raw) => firstEvents.push(raw));
    await first.adapter.initialize();
    const firstEpoch = first.adapter.eventSource.capabilities.sourceEpoch;
    const firstClock = first.adapter.sampleGameClock();
    await first.adapter.shutdown();
    await sleep(500);
    const offlineClock = first.adapter.sampleGameClock();
    assert.equal(offlineClock.onlineState, "offline");
    assert.equal(offlineClock.worldAgeTicks, null);
    assert.equal(offlineClock.observedTicksSinceBaseline, null);
    assert.ok(offlineClock.sampledAt >= firstClock.sampledAt);
    const firstCount = firstEvents.length;

    const second = makeConnection();
    const secondEvents = [];
    await second.adapter.eventSource.subscribe((raw) => secondEvents.push(raw));
    await second.adapter.initialize();
    await sleep(500);
    first.bots[0].emit("spawn");
    first.bots[0].emit("death");
    first.bots[0].emit("kicked", "late");
    first.bots[0].emit("error", new Error("late error"));
    first.bots[0].emit("end", "late end");
    await sleep(300);
    assert.equal(second.adapter.readEnvironmentIdentity().sourceEpoch, 1);
    assert.equal(firstEvents.length, firstCount);
    assert.ok(secondEvents.length > 0, "the replacement source must emit events");
    assert.equal(
      secondEvents.some(
        (event) => event.facts?.type === "connection.spawned"
      ),
      true
    );
    assert.equal(
      secondEvents.every((event) => event.sourceEpoch !== firstEpoch),
      true
    );
    const clock = second.adapter.sampleGameClock();
    assert.equal(clock.continuity, "baseline");
    assert.equal(clock.onlineState, "online");

    details.firstEpoch = firstEpoch;
    details.secondEpoch = second.adapter.eventSource.capabilities.sourceEpoch;
    details.firstEventCountAfterReplacement = firstEvents.length;
    details.secondEvents = secondEvents.map((event) => ({
      type: event.facts.type,
      sourceEpoch: event.sourceEpoch,
      sequence: event.sequence,
    }));
    details.clock = clock;
    details.firstClock = firstClock;
    details.offlineClock = offlineClock;
    details.lateCallbacksDropped = firstEvents.length === firstCount;
    details.firstUsername = first.username;
    details.secondUsername = second.username;
  });

  if (l5 !== null) {
    await scenario("b04-l5-intake-real-snapshot", async (details) => {
      details.evidenceLevel = "E2";
      const conn = makeConnection();
      await conn.adapter.initialize();
      await sleep(800);
      const snapshot = conn.adapter.captureSnapshot();
      const world = {
        worldId: "e4-world",
        generation: "e4-generation",
        gameId: "minecraft",
        edition: "java",
        adapterId: "minecraft-mineflayer",
      };
      const scope = { type: "world", worldId: "e4-world" };
      const store = l5.createInMemoryWorldStore({ providerId: "e4-world-provider" });
      const provider = l5.createWorldModelProvider({
        store,
        trustedSourceIds: ["minecraft-mineflayer"],
      });
      const first = await l5.ingestMinecraftSnapshot(snapshot, {
        world,
        factScope: scope,
        provider,
        now: () => Date.now(),
      });
      const second = await l5.ingestMinecraftSnapshot(snapshot, {
        world,
        factScope: scope,
        provider,
        now: () => Date.now(),
      });
      assert.ok(first.accepted > 0);
      assert.equal(second.accepted, 0);
      assert.equal(second.duplicate, first.accepted);
      const current = await provider.getCurrent({ world }, { scope });
      assert.ok(current.items.length > 0);

      details.snapshotCaptureId = snapshot.captureId;
      details.first = {
        batches: first.batches,
        accepted: first.accepted,
        rejected: first.rejected,
        duplicate: first.duplicate,
        late: first.late,
      };
      details.second = {
        batches: second.batches,
        accepted: second.accepted,
        rejected: second.rejected,
        duplicate: second.duplicate,
        late: second.late,
      };
      details.currentItems = current.items.length;
      details.username = conn.username;
    }, "E2");
  } else {
    notRun(
      "b04-l5-intake-real-snapshot",
      "cognitive-resources contract artifact is not installed",
      "E2"
    );
  }

  await scenario("b05-login-write-rejection", async (details) => {
    const conn = makeConnection();
    const initialized = conn.adapter.initialize();
    const rejected = await conn.adapter.actions.look({ yaw: 0, pitch: 0.2 });
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.stopReason, "not_ready");
    assert.equal(rejected.acceptedAt, null);
    assert.equal(rejected.startedAt, null);
    assert.equal(rejected.sdkOutcome, "not_invoked");
    await initialized;
    await sleep(400);
    const stats = conn.statsList[0];
    const actionWrites = b05ActionWrites(stats);
    assert.deepEqual(actionWrites, [], "no application gameplay packet may be written before ready");
    details.receipt = {
      status: rejected.status,
      stopReason: rejected.stopReason,
      sdkOutcome: rejected.sdkOutcome,
      actionId: rejected.actionId,
    };
    details.actionWrites = actionWrites;
    details.gameplayWritesDuringLogin = b05GameplayWrites(stats).map((write) => write.name);
    details.username = conn.username;
  });

  await scenario("b05-look-single-step", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    const before = conn.adapter.captureSnapshot();
    const beforePosition = b05Position(before);
    const writesBefore = conn.statsList[0].writes.length;
    const result = await conn.adapter.actions.look({ yaw: Math.PI / 2, pitch: 0.35 });
    await sleep(150);
    const after = conn.adapter.captureSnapshot();
    const afterPosition = b05Position(after);
    assert.equal(result.status, "completed");
    assert.equal(result.observedOutcome, "confirmed");
    assert.equal(result.attribution, "exact_target_effect");
    assert.ok(result.beforeCaptureId && result.afterCaptureId);
    assert.ok(
      Math.abs((observationValue(after, "self.yaw") ?? 0) - Math.PI / 2) < 0.05,
      "observed yaw must match the requested yaw"
    );
    assert.ok(Math.abs((observationValue(after, "self.pitch") ?? 0) - 0.35) < 0.05);
    assert.ok(
      Math.hypot(afterPosition.x - beforePosition.x, afterPosition.z - beforePosition.z) < 0.05,
      "look must not move the body horizontally"
    );
    const newWrites = conn.statsList[0].writes.slice(writesBefore).map((write) => write.name);
    assert.equal(newWrites.includes("block_dig"), false);
    assert.equal(newWrites.includes("block_place"), false);
    assert.equal(newWrites.includes("use_item"), false);
    details.beforeCaptureId = result.beforeCaptureId;
    details.afterCaptureId = result.afterCaptureId;
    details.yaw = observationValue(after, "self.yaw");
    details.pitch = observationValue(after, "self.pitch");
    details.newWrites = newWrites;
    details.username = conn.username;
  });

  await scenario("b05-press-keys-release", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    const space = await b05Workspace(conn, 4, 0);
    const before = b05Position(conn.adapter.captureSnapshot());
    const result = await conn.adapter.actions.pressKeys({ keys: { forward: true }, durationMs: 350 });
    await sleep(300);
    const after = b05Position(conn.adapter.captureSnapshot());
    const moved = Math.hypot(after.x - before.x, after.z - before.z);
    assert.equal(result.status, "completed");
    assert.equal(result.controlState?.releaseConfirmed, true);
    assert.ok(moved > 0.1, `expected observed displacement, got ${moved}`);
    const resting = b05Position(conn.adapter.captureSnapshot());
    await sleep(300);
    const later = b05Position(conn.adapter.captureSnapshot());
    assert.ok(
      Math.hypot(later.x - resting.x, later.z - resting.z) < 0.05,
      "the forward control must be released"
    );
    details.workspace = space;
    details.moved = moved;
    details.controlState = result.controlState;
    details.summary = result.summary;
    details.username = conn.username;
  });

  await scenario("b05-press-keys-cancel", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    const space = await b05Workspace(conn, -4, 0);
    const controller = new AbortController();
    const pending = conn.adapter.actions.pressKeys({
      keys: { forward: true },
      durationMs: 5000,
      signal: controller.signal,
    });
    await sleep(150);
    controller.abort();
    const result = await pending;
    assert.ok(result.status === "cancelled" || result.status === "partial");
    assert.equal(result.stopReason, "aborted");
    assert.equal(result.controlState?.releaseConfirmed, true);
    assert.equal(conn.bots[0].getControlState("forward"), false);
    details.workspace = space;
    details.status = result.status;
    details.controlState = result.controlState;
    details.summary = result.summary;
    details.username = conn.username;
  });

  await scenario("b05-move-step-bounded", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    const space = await b05Workspace(conn, 8, 0);
    const before = b05Position(conn.adapter.captureSnapshot());
    const result = await conn.adapter.actions.moveStep({
      direction: "E",
      distance: 1,
      maxDurationMs: 2000,
    });
    const after = b05Position(conn.adapter.captureSnapshot());
    const dx = after.x - before.x;
    details.endEnv = {
      onGround: conn.bots[0].entity?.onGround,
      supportFloor: blockAtName(conn.bots[0], { x: Math.floor(after.x), y: Math.floor(after.y + 0.05) - 1, z: Math.floor(after.z) }),
      supportMinusOne: blockAtName(conn.bots[0], { x: Math.floor(after.x), y: Math.floor(after.y) - 1, z: Math.floor(after.z) }),
      position: after,
    };
    details.receipt = {
      status: result.status,
      stopReason: result.stopReason,
      observedOutcome: result.observedOutcome,
      effectsKnown: result.effectsKnown,
      observedEffects: result.observedEffects,
      diagnostics: result.diagnostics,
    };
    assert.equal(result.status, "completed");
    assert.equal(result.controlState?.releaseConfirmed, true);
    assert.ok(dx >= 0.85, `expected about one block east, got ${dx}`);
    assert.ok(result.observedEffects.some((effect) => effect.kind === "world.support_block"));
    details.workspace = space;
    details.dx = dx;
    details.supports = result.observedEffects.filter((effect) => effect.kind === "world.support_block");
    details.summary = result.summary;
    details.username = conn.username;
  });

  await scenario("b05-mine-exact-cell", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    const bot = conn.bots[0];
    const space = await b05Workspace(conn, 0, 8);
    const target = { x: space.x + 2, y: space.y, z: space.z };
    const neighbour = { x: space.x + 2, y: space.y, z: space.z + 1 };
    command(server, `setblock ${target.x} ${target.y} ${target.z} minecraft:dirt`);
    command(server, `setblock ${neighbour.x} ${neighbour.y} ${neighbour.z} minecraft:stone`);
    await b05WaitForBlock(bot, target, "dirt", "the mine target");
    await b05WaitForBlock(bot, neighbour, "stone", "the untouched neighbour");
    const targetBeforeAction = blockAtName(bot, target);
    const result = await conn.adapter.actions.mineCell({
      position: target,
      expectedBlock: "dirt",
    });
    await sleep(250);
    details.receipt = {
      status: result.status,
      stopReason: result.stopReason,
      observedOutcome: result.observedOutcome,
      effectsKnown: result.effectsKnown,
      attribution: result.attribution,
      observedEffects: result.observedEffects,
      inputs: result.inputs,
    };
    details.summary = result.summary;
    details.diagnostics = result.diagnostics;
    details.targetBeforeAction = targetBeforeAction;
    assert.equal(result.status, "completed");
    assert.equal(result.observedOutcome, "confirmed");
    assert.equal(result.attribution, "exact_target_effect");
    assert.equal(blockAtName(bot, target), "air");
    assert.equal(blockAtName(bot, neighbour), "stone");
    details.workspace = space;
    details.target = target;
    details.neighbour = neighbour;
    details.targetAfter = blockAtName(bot, target);
    details.neighbourAfter = blockAtName(bot, neighbour);
    details.receipt = {
      status: result.status,
      stopReason: result.stopReason,
      observedOutcome: result.observedOutcome,
      effectsKnown: result.effectsKnown,
      beforeCaptureId: result.beforeCaptureId,
      afterCaptureId: result.afterCaptureId,
    };
    details.username = conn.username;
  });

  await scenario("b05-place-exact-cell", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    const bot = conn.bots[0];
    const space = await b05Workspace(conn, 0, -8);
    const support = { x: space.x + 1, y: space.y, z: space.z };
    const target = { x: space.x + 2, y: space.y, z: space.z };
    command(server, `setblock ${support.x} ${support.y} ${support.z} minecraft:stone`);
    command(server, `setblock ${target.x} ${target.y} ${target.z} minecraft:air`);
    command(server, `give ${conn.username} minecraft:dirt 4`);
    await b05WaitForBlock(bot, support, "stone", "the place support");
    await b05WaitForBlock(bot, target, "air", "the place target");
    await b05WaitForItem(bot, "dirt", "the dirt stack");
    const dirtSlot = bot.inventory.items().find((item) => item.name === "dirt")?.slot;
    assert.equal(Number.isInteger(dirtSlot), true, "the dirt stack slot must be observable");
    const beforeCount = b05ItemCount(bot, "dirt");
    const targetBeforeAction = blockAtName(bot, target);
    const supportBeforeAction = blockAtName(bot, support);
    const result = await conn.adapter.actions.placeCell({
      position: target,
      item: "dirt",
      inventorySlot: dirtSlot,
      support,
      face: "east",
    });
    await sleep(250);
    details.receipt = {
      status: result.status,
      stopReason: result.stopReason,
      observedOutcome: result.observedOutcome,
      effectsKnown: result.effectsKnown,
      attribution: result.attribution,
      observedEffects: result.observedEffects,
      inputs: result.inputs,
    };
    details.summary = result.summary;
    details.diagnostics = result.diagnostics;
    details.targetBeforeAction = blockAtName(bot, target);
    assert.equal(result.status, "completed");
    assert.equal(result.observedOutcome, "confirmed");
    assert.equal(blockAtName(bot, target), "dirt");
    assert.equal(blockAtName(bot, support), "stone");
    assert.equal(b05ItemCount(bot, "dirt"), beforeCount - 1);
    details.workspace = space;
    details.support = support;
    details.target = target;
    details.targetAfter = blockAtName(bot, target);
    details.supportAfter = blockAtName(bot, support);
    details.resourceChanges = result.resourceChanges;
    details.receipt = {
      status: result.status,
      stopReason: result.stopReason,
      observedOutcome: result.observedOutcome,
      beforeCaptureId: result.beforeCaptureId,
      afterCaptureId: result.afterCaptureId,
    };
    details.summary = result.summary;
    details.diagnostics = result.diagnostics;
    details.targetBeforeAction = targetBeforeAction;
    details.supportBeforeAction = supportBeforeAction;
    details.username = conn.username;
  });

  await scenario("b05-interact-exact-target", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    const bot = conn.bots[0];
    const space = await b05Workspace(conn, 8, 8);
    const lever = { x: space.x + 2, y: space.y, z: space.z };
    command(
      server,
      `setblock ${lever.x} ${lever.y} ${lever.z} minecraft:lever[face=floor,facing=north,powered=false]`
    );
    await b05WaitForBlock(bot, lever, "lever", "the lever");
    await waitFor(
      () => blockAtProperties(bot, lever)?.powered === false,
      5_000,
      "the lever to be observed unpowered"
    );
    const before = blockAtProperties(bot, lever);
    assert.equal(before?.powered, false);
    const targetBeforeAction = blockAtName(bot, lever);
    const result = await conn.adapter.actions.interact({
      target: { kind: "block", position: lever },
      item: null,
    });
    await sleep(250);
    const after = blockAtProperties(bot, lever);
    details.receipt = {
      status: result.status,
      stopReason: result.stopReason,
      observedOutcome: result.observedOutcome,
      effectsKnown: result.effectsKnown,
      attribution: result.attribution,
      observedEffects: result.observedEffects,
    };
    assert.equal(result.status, "completed");
    assert.equal(result.observedOutcome, "confirmed");
    assert.equal(result.attribution, "exact_target_effect");
    assert.equal(after?.powered, true);
    details.workspace = space;
    details.lever = lever;
    details.before = before;
    details.after = after;
    details.receipt = { status: result.status, stopReason: result.stopReason };
    details.summary = result.summary;
    details.diagnostics = result.diagnostics;
    details.targetBeforeAction = targetBeforeAction;
    details.username = conn.username;
  });

  await scenario("b05-use-item-exact", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    const bot = conn.bots[0];
    const space = await b05Workspace(conn, -8, 8);
    command(server, `give ${conn.username} minecraft:snowball 4`);
    await b05WaitForItem(bot, "snowball", "the snowball stack");
    const snowballSlot = bot.inventory.items().find((item) => item.name === "snowball")?.slot;
    assert.equal(Number.isInteger(snowballSlot), true, "the snowball slot must be observable");
    const before = b05ItemCount(bot, "snowball");
    const result = await conn.adapter.actions.useItem({
      item: "snowball",
      inventorySlot: snowballSlot,
      target: { kind: "self" },
    });
    await sleep(250);
    const after = b05ItemCount(bot, "snowball");
    assert.equal(result.status, "completed");
    assert.equal(result.observedOutcome, "confirmed");
    assert.equal(after, before - 1);
    assert.ok(result.resourceChanges.some((change) => change.item === "snowball" && change.delta === -1));
    details.workspace = space;
    details.before = before;
    details.after = after;
    details.resourceChanges = result.resourceChanges;
    details.summary = result.summary;
    details.username = conn.username;
  });

  await scenario("b05-equip-exact", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    const bot = conn.bots[0];
    const space = await b05Workspace(conn, 0, 12);
    command(server, `give ${conn.username} minecraft:iron_pickaxe 1`);
    await b05WaitForItem(bot, "iron_pickaxe", "the pickaxe stack");
    const result = await conn.adapter.actions.equip({
      item: "iron_pickaxe",
      destination: "hand",
    });
    assert.equal(result.status, "completed");
    assert.equal(result.observedOutcome, "confirmed");
    assert.equal(bot.heldItem?.name, "iron_pickaxe");
    details.workspace = space;
    details.heldItem = bot.heldItem?.name ?? null;
    details.receipt = {
      status: result.status,
      stopReason: result.stopReason,
      observedOutcome: result.observedOutcome,
    };
    details.username = conn.username;
  });

  notRun(
    "b05-dismount-exact",
    "B05 has no mount primitive; dismount is covered by E1 with a controlled vehicle"
  );

  await scenario("b05-hit-exact-entity", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    const bot = conn.bots[0];
    const space = await b05Workspace(conn, 8, -8);
    const tag = "ludens_b05_hit";
    command(server, `kill @e[tag=${tag}]`);
    const summonX = space.x + 2.5;
    const summonZ = space.z + 0.5;
    command(server, `summon minecraft:cow ${summonX} ${space.y} ${summonZ} {NoAI:1b,NoGravity:1b,Silent:1b,PersistenceRequired:1b,Tags:["${tag}"]}`);
    await waitFor(
      () =>
        Object.values(bot.entities).some(
          (entity) =>
            entity.name === "cow" &&
            entity.position &&
            Math.abs(entity.position.x - summonX) < 2 &&
            Math.abs(entity.position.z - summonZ) < 2
        ),
      5_000,
      "the summoned cow"
    );
    const cow = Object.values(bot.entities).find(
      (entity) =>
        entity.name === "cow" &&
        entity.position &&
        Math.abs(entity.position.x - summonX) < 2 &&
        Math.abs(entity.position.z - summonZ) < 2
    );
    assert.ok(cow);
    const result = await conn.adapter.actions.hitEntity({
      entityId: cow.id,
      expectedName: "cow",
    });
    details.receipt = {
      status: result.status,
      stopReason: result.stopReason,
      sdkOutcome: result.sdkOutcome,
      observedOutcome: result.observedOutcome,
      observedEffects: result.observedEffects,
      inputs: result.inputs,
    };
    details.summary = result.summary;
    details.diagnostics = result.diagnostics;
    details.cowPosition = cow.position;
    details.selfPosition = observationValue(conn.adapter.captureSnapshot(), "self.position");
    command(server, `kill @e[tag=${tag}]`);
    assert.equal(result.sdkOutcome, "returned");
    assert.ok(result.status === "unknown" || result.status === "completed");
    assert.equal(
      result.observedEffects.filter((effect) => effect.kind === "entity.attack").length,
      1
    );
    assert.ok(result.observedEffects.some((effect) => effect.kind === "entity.present"));
    details.workspace = space;
    details.entityId = cow.id;
    details.entityName = cow.name;
    details.attribution = result.attribution;
    details.username = conn.username;
  });

  await scenario("b05-disconnect-during-action", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    const space = await b05Workspace(conn, -8, -8);
    const pending = conn.adapter.actions.pressKeys({
      keys: { forward: true },
      durationMs: 5000,
    });
    await sleep(200);
    command(server, `kick ${conn.username} ludens_b05_disconnect`);
    const result = await pending;
    assert.ok(
      result.status === "cancelled" || result.status === "partial" || result.status === "unknown"
    );
    assert.equal(result.stopReason, "connection_lost");
    assert.equal(result.controlState?.releaseConfirmed, true);
    assert.equal(conn.calls.length, 1, "the adapter must not reconnect");
    const firstEpoch = conn.adapter.readEnvironmentIdentity().sourceEpoch;
    const replacement = makeConnection();
    await replacement.adapter.initialize();
    await sleep(400);
    const replacementEpoch = replacement.adapter.readEnvironmentIdentity().sourceEpoch;
    assert.equal(replacementEpoch, 1);
    assert.ok(firstEpoch >= 2);
    assert.equal(replacement.calls.length, 1);
    await replacement.adapter.shutdown();
    details.workspace = space;
    details.status = result.status;
    details.stopReason = result.stopReason;
    details.controlState = result.controlState;
    details.firstEpoch = firstEpoch;
    details.replacementEpoch = replacementEpoch;
    details.firstCalls = conn.calls.length;
    details.replacementCalls = replacement.calls.length;
    details.username = conn.username;
  });

  await scenario("b05-shutdown-during-control", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    const space = await b05Workspace(conn, 4, 8);
    const pending = conn.adapter.actions.pressKeys({
      keys: { forward: true },
      durationMs: 5000,
    });
    await sleep(200);
    const closing = conn.adapter.shutdown();
    const result = await pending;
    assert.equal(result.status, "cancelled");
    assert.equal(result.stopReason, "shutdown");
    assert.equal(result.controlState?.releaseConfirmed, true);
    await closing;
    await sleep(200);
    assert.equal(conn.bots[0].getControlState("forward"), false);
    details.workspace = space;
    details.status = result.status;
    details.stopReason = result.stopReason;
    details.controlState = result.controlState;
    details.identityAfterShutdown = conn.adapter.readEnvironmentIdentity();
    details.username = conn.username;
  });

  await scenario("b06-operation-id-once", async (details) => {
    const ledgerDirectory = join(EVIDENCE_DIR, `b06-ledger-${Date.now()}`);
    mkdirSync(ledgerDirectory, { recursive: true });
    const identity = {
      registrationId: "reg.e4.snowball",
      providerRegistrationRevision: "rev.e4",
      bindingKey: "binding.e4.snowball",
      implementationId: "impl.minecraft.use_snowball",
      implementationVersion: "1.0.0",
    };
    const operationId = `op-e4-${Date.now()}`;
    const effects = [{ effectKey: "item:snowball", amount: 1 }];
    let conn = null;
    let observedSlot = null;
    const base = {
      identity,
      declareEffects: () => effects,
      async invoke() {
        const bot = conn.bots[0];
        const slot = bot.inventory.items().find((item) => item.name === "snowball")?.slot;
        assert.equal(Number.isInteger(slot), true, "a snowball slot must be observable");
        observedSlot = slot;
        return conn.adapter.actions.useItem({
          item: "snowball",
          inventorySlot: slot,
          target: { kind: "self" },
        });
      },
    };
    conn = makeConnection({
      worldIdentity: "e4:b06:world",
      worldGeneration: "e4-gen-1",
      operationLedger: {
        directory: ledgerDirectory,
        effectLimits: [{ effectKey: "item:snowball", amount: 4 }],
      },
      baseImplementations: [base],
    });
    await conn.adapter.initialize();
    await sleep(500);
    const space = await b05Workspace(conn, -4, -8);
    command(server, `give ${conn.username} minecraft:snowball 4`);
    await b05WaitForItem(conn.bots[0], "snowball", "the snowball stack");

    const port = conn.adapter.getSkillAdapterPort({
      portId: "e4-port",
      scopeId: "e4-scope",
    });
    const implementation = await port.getBaseImplementation(identity);
    assert.ok(implementation, "the injected base implementation must resolve");
    const reservation = await port.reserveEffect({
      operationId,
      implementation: identity,
      effects,
    });
    assert.deepEqual(reservation, { kind: "reserved" });

    const before = b05ItemCount(conn.bots[0], "snowball");
    const first = await implementation.invoke({
      operationId,
      implementation: identity,
      inputs: {},
      reservedEffects: effects,
    });
    const afterFirst = b05ItemCount(conn.bots[0], "snowball");
    const second = await implementation.invoke({
      operationId,
      implementation: identity,
      inputs: {},
      reservedEffects: effects,
    });
    const afterSecond = b05ItemCount(conn.bots[0], "snowball");
    const lookup = await port.getOperationStatus(operationId);
    await port.settleEffect({
      operationId,
      reserved: effects,
      consumed: first.consumedEffects,
      outcome: first.status,
    });
    await port.settleEffect({
      operationId,
      reserved: effects,
      consumed: first.consumedEffects,
      outcome: first.status,
    });

    assert.equal(first.status, "completed");
    assert.equal(second.status, "completed");
    assert.equal(second.observedAt, first.observedAt);
    assert.equal(afterFirst, before - 1);
    assert.equal(afterSecond, afterFirst);
    assert.deepEqual(first.consumedEffects, effects);
    assert.equal(lookup.status, "known");
    assert.equal(lookup.result?.operationId, operationId);
    details.workspace = space;
    details.operationId = operationId;
    details.ledgerDirectory = ledgerDirectory;
    details.first = {
      status: first.status,
      effectsKnown: first.effectsKnown,
      consumedEffects: first.consumedEffects,
      observedAt: first.observedAt,
    };
    details.second = {
      status: second.status,
      observedAt: second.observedAt,
    };
    details.snowball = { slot: observedSlot, before, afterFirst, afterSecond };
    details.lookup = { status: lookup.status, operationId: lookup.result?.operationId };
    details.username = conn.username;
  });

  const a7SpatialModule = await import("../src/spatial/index.ts");
  const a7NavigationModule = await import("../src/navigation/index.ts");
  a7CreateSpatialMemory = a7SpatialModule.createMinecraftSpatialMemory;
  a7CreateNavigation = a7NavigationModule.createMinecraftNavigation;
  a7NavigationRules = a7NavigationModule.createMinecraftNavigationRules;

  // A7c: controlled navigation platform. These gamerules are applied only
  // after the earlier scenarios so they cannot change clock/entity evidence.
  const a7SetupCommands = [
    "gamerule doDaylightCycle false",
    "gamerule doWeatherCycle false",
    "gamerule doMobSpawning false",
    "gamerule fallDamage false",
    "gamerule keepInventory true",
    "difficulty peaceful",
    "time set day",
    "weather clear",
    "forceload add 1980 1980 2130 2060",
    // Straight lane: 5 wide, floor y=300 (feet 301).
    "fill 1990 300 1990 2030 300 1994 minecraft:stone",
    // Narrow L turn: one-wide floor with two-high walls.
    "fill 2040 300 2000 2058 300 2000 minecraft:stone",
    "fill 2058 300 2001 2058 300 2010 minecraft:stone",
    "fill 2040 301 1999 2058 302 1999 minecraft:stone",
    // Leave the corner cell (2058,2001) open for the north lane.
    "fill 2040 301 2001 2057 302 2001 minecraft:stone",
    "fill 2057 301 2001 2057 302 2010 minecraft:stone",
    "fill 2059 301 2001 2059 302 2010 minecraft:stone",
    // One-block step up/down platform.
    "fill 2060 300 2020 2076 300 2024 minecraft:stone",
    "fill 2066 301 2020 2070 301 2024 minecraft:stone",
    // One-block same-height jump gap.
    "fill 2078 300 2030 2094 300 2034 minecraft:stone",
    "fill 2086 300 2030 2086 300 2034 minecraft:air",
    // One-block drop ledge.
    "fill 2096 300 2040 2104 300 2044 minecraft:stone",
    "fill 2105 299 2040 2115 299 2044 minecraft:stone",
  ];
  for (const value of a7SetupCommands) command(server, value);
  await sleep(2_000);
  a7Navigation.setup = { commands: a7SetupCommands };

  await scenario("a7-navigation-platform", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    // Client-side chunks load around the body (view-distance is 4), so visit
    // each feature before reading it rather than trusting /forceload alone.
    const expected = [
      { pose: A7_PLATFORM.straight.start, position: { x: 1991, y: 300, z: 1992 }, block: "stone", label: "straight support" },
      { pose: A7_PLATFORM.turn.start, position: { x: 2044, y: 300, z: 2000 }, block: "stone", label: "turn floor" },
      { pose: A7_PLATFORM.turn.start, position: { x: 2058, y: 300, z: 2007 }, block: "stone", label: "turn target" },
      { pose: A7_PLATFORM.step.start, position: { x: 2068, y: 301, z: 2022 }, block: "stone", label: "step plateau" },
      { pose: A7_PLATFORM.jump.start, position: { x: 2086, y: 300, z: 2032 }, block: "air", label: "jump gap" },
      { pose: A7_PLATFORM.drop.start, position: { x: 2110, y: 299, z: 2042 }, block: "stone", label: "drop landing" },
    ];
    details.blocks = [];
    for (const entry of expected) {
      await a7Teleport(server, conn, entry.pose, `platform pose ${entry.label}`);
      let fact = conn.adapter.readBlocks([entry.position]).facts[0];
      for (let attempt = 0; attempt < 20 && fact.status !== "observed"; attempt += 1) {
        await sleep(250);
        fact = conn.adapter.readBlocks([entry.position]).facts[0];
      }
      details.blocks.push({
        label: entry.label,
        position: fact.position,
        status: fact.status,
        block: fact.block,
      });
    }
    for (let index = 0; index < details.blocks.length; index += 1) {
      const fact = details.blocks[index];
      assert.equal(fact.status, "observed", `${fact.label} must be loaded and readable`);
      assert.equal(fact.block, expected[index].block, `${fact.label} has the built block`);
    }
    a7Navigation.setup.blocks = details.blocks;
    details.username = conn.username;
  });

  await scenario("a7-navigation-straight-windows", async (details) => {
    await a7RequireArrival(server, A7_PLATFORM.straight.name, A7_PLATFORM.straight, details);
  });

  await scenario("a7-navigation-narrow-turn", async (details) => {
    await a7RequireArrival(server, A7_PLATFORM.turn.name, A7_PLATFORM.turn, details);
  });

  await scenario("a7-navigation-step-up-down", async (details) => {
    await a7RequireArrival(server, A7_PLATFORM.step.name, A7_PLATFORM.step, details);
  });

  await scenario("a7-navigation-jump-gap", async (details) => {
    await a7RequireArrival(server, A7_PLATFORM.jump.name, A7_PLATFORM.jump, details);
  });

  await scenario("a7-navigation-drop-ledge", async (details) => {
    await a7RequireArrival(server, A7_PLATFORM.drop.name, A7_PLATFORM.drop, details);
  });

  await scenario("a7-navigation-cancel-mid-route", async (details) => {
    const conn = makeConnection();
    await conn.adapter.initialize();
    await sleep(500);
    const harness = a7CreateHarness(conn, "cancel");
    try {
      await harness.spatial.initialize();
      const testCase = A7_PLATFORM.straight;
      await a7Teleport(server, conn, testCase.start, "cancel start pose");
      details.ingest = await a7IngestCells(
        conn.adapter,
        harness.spatial,
        a7CellGrid(testCase.cells),
        "cancel"
      );
      const startedAt = performance.now();
      const run = harness.navigation.travelTo({
        delegationId: `a7-cancel-${Date.now()}`,
        target: { kind: "cell", position: { x: 2028, y: 301, z: 1992 } },
        arrival: { kind: "near", radius: 0.75, metric: "horizontal" },
        targetSource: { kind: "e2e-a7-navigation" },
        budget: {
          maxWallTimeMs: 60_000,
          maxDistance: 256,
          maxSegments: 64,
          maxActions: 256,
          maxVerifications: 512,
          perSegmentTimeoutMs: 8_000,
        },
      });
      await waitFor(
        () => harness.navigation.readDiagnostics().active,
        15_000,
        "a navigation delegation to become active"
      );
      // The first rolling walk action runs for up to 5s; cancel inside it.
      await sleep(1_200);
      const delegationActive = harness.navigation.readDiagnostics().active;
      const cancelSnapshot = conn.adapter.captureSnapshot();
      const cancelFeet = observationValue(cancelSnapshot, "self.position");
      const cancelOnGround = observationValue(cancelSnapshot, "self.on_ground");
      const cancelSupport = observationValue(cancelSnapshot, "world.support_block");
      harness.navigation.cancel("a7-cancel-mid-route");
      const result = await run;
      const elapsedMs = performance.now() - startedAt;
      const finalFeet = observationValue(conn.adapter.captureSnapshot(), "self.position");
      const summary = a7SummarizeResult(
        result,
        elapsedMs,
        testCase.start,
        finalFeet,
        harness.actionLog
      );
      summary.case = "cancel-mid-route";
      summary.cancelledAtFeet = cancelFeet;
      summary.cancelledOnGround = cancelOnGround;
      summary.cancelledSupport = cancelSupport ?? null;
      summary.delegationActiveAtCancel = delegationActive;
      // Mid-action means the dispatched action was aborted while partial, not
      // merely that the delegation was still active.
      summary.cancelledDuringAction = summary.actionTrace.some(
        (entry) => entry.status === "partial" && entry.stopReason === "aborted"
      );
      summary.cancelledBeforeTarget =
        cancelFeet !== null && Math.floor(cancelFeet.x) < 2028;
      details.case = summary;
      a7Navigation.cancellation = summary;
      assert.equal(
        summary.status,
        "CANCELLED",
        `mid-route cancel must yield CANCELLED; got ${summary.status}/${summary.stopReason}`
      );
      assert.equal(
        summary.cancelledDuringAction,
        true,
        "the cancel must abort a partially completed action"
      );
      assert.equal(summary.cancelledBeforeTarget, true, "the cancel must occur before the target");
    } finally {
      await harness.spatial.close().catch(() => {});
    }
  });

  evidence.a7Navigation = a7Navigation;
  const a7Lines = [...a7Navigation.cases, ...(a7Navigation.cancellation === null ? [] : [a7Navigation.cancellation])]
    .map((entry) => {
      const final = entry.finalFeet === null ? "unreadable" : `${entry.finalFeet.x.toFixed(2)},${entry.finalFeet.y.toFixed(2)},${entry.finalFeet.z.toFixed(2)}`;
      const segments = entry.segments.map((segment) => `${segment.kind}:${segment.stopReason ?? "ok"}`).join("+") || "none";
      return `${entry.case}=${entry.status}/${entry.stopReason} final=${final} segments=${entry.segmentCount} actions=${entry.actionCount} [${segments}]`;
    });
  for (const line of a7Lines) console.log(`A7 ${line}`);

  notRun(
    "b04-unloaded-chunk-boundary",
    "the harness cannot deterministically force an unloaded chunk while keeping a live observation"
  );
} finally {
  await stopServer(server);
  try {
    evidence.serverLogSha256 = `sha256:${createHash("sha256")
      .update(readFileSync(join(EVIDENCE_DIR, "server-e4.log")))
      .digest("hex")}`;
  } catch {
    evidence.serverLogSha256 = null;
  }
}

evidence.completedAt = new Date().toISOString();
evidence.result = failures.length === 0 ? "PASS" : "FAIL";
evidence.failures = failures;
writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`);

console.log("");
console.log(`E4 ${evidence.result}: ${evidence.scenarios.length} scenarios, ${failures.length} failed`);
console.log(`evidence: ${EVIDENCE_PATH}`);
process.exit(failures.length === 0 ? 0 : 1);
