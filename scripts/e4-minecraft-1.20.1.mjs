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
};

const failures = [];

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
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
      botVersion: bot.version,
    };
    statsList.push(stats);

    const client = bot._client;
    const write = client.write.bind(client);
    client.write = (name, params) => {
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

async function scenario(name, body) {
  const record = { name, result: "PASS", details: {} };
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

const server = await startServer();
const reportedVersion = server.output().match(/Starting minecraft server version (\S+)/);
evidence.environment.serverVersion = reportedVersion?.[1] ?? "unknown";
console.log(`[client] server ready (${String(evidence.environment.serverVersion)})`);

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
} finally {
  await stopServer(server);
}

evidence.completedAt = new Date().toISOString();
evidence.result = failures.length === 0 ? "PASS" : "FAIL";
evidence.failures = failures;
writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`);

console.log("");
console.log(`E4 ${evidence.result}: ${evidence.scenarios.length} scenarios, ${failures.length} failed`);
console.log(`evidence: ${EVIDENCE_PATH}`);
process.exit(failures.length === 0 ? 0 : 1);
