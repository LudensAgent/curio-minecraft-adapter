/**
 * P3: the visibility sampler in the real Host lifecycle.
 *
 * The controlled bot provides the pose, dimension bounds and block shapes; the
 * real spatial owner, scheduler, scanner and module host run production code.
 * No server is involved.
 */

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AdapterHostInput } from "@ludensagent/composition/adapter-module";

import {
  createMinecraftAdapterModule,
  type MinecraftAdapterHost,
  type MinecraftVisibilityModuleOptions,
} from "../src/module.ts";
import { readSpatialVisionCell } from "../src/spatial/memory.ts";
import type { MinecraftSpatialMemory } from "../src/spatial/index.ts";
import { createActionTransport, type ActionTransport } from "./fixtures/action-owner.ts";
import {
  MODULE_CONNECTION,
  MODULE_IMPLEMENTATIONS,
  MODULE_WORLD,
} from "./fixtures/module-catalog.ts";

const WALL = {
  name: "stone",
  position: { x: 0, y: 64, z: -1 },
  stateId: 1,
  diggable: true,
  boundingBox: "block" as const,
  props: {},
  shapes: [[0, 0, 0, 1, 1, 1]] as const,
};

const AIR = {
  name: "air",
  position: { x: 0, y: 64, z: 0 },
  stateId: 0,
  diggable: false,
  boundingBox: "empty" as const,
  props: {},
  shapes: [] as const,
};

function transport(): ActionTransport {
  return createActionTransport({
    position: { x: 0.5, y: 63, z: 0.5 },
    minY: -64,
    height: 384,
    dimension: "overworld",
    blocks: [AIR, WALL],
  });
}

function hostInput(directory: string): AdapterHostInput {
  return {
    connection: MODULE_CONNECTION,
    dataDir: directory,
    worldIdentity: MODULE_WORLD,
    baseImplementations: { entries: MODULE_IMPLEMENTATIONS },
    clock: () => Date.now(),
  };
}

const VISIBILITY: MinecraftVisibilityModuleOptions = {
  scan: {
    gridColumns: 1,
    gridRows: 1,
    maxPlannedRays: 1,
    maxDistance: 8,
    sliceBudgetMs: 50,
    softDeadlineMs: 1_000,
  },
  schedule: {
    coalesceWindowMs: 10,
    minScanIntervalMs: 20,
    idleRescanMs: 5_000,
    translationThreshold: 1,
    angleThresholdDegrees: 12,
  },
  writeBatchSize: 8,
  maxAirUpdates: 4,
};

async function waitFor(
  predicate: () => boolean,
  label: string,
  attempts = 400
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function startHost(
  directory: string,
  run: ActionTransport,
  visibility: MinecraftVisibilityModuleOptions = VISIBILITY
) {
  const module = createMinecraftAdapterModule({
    createBot: run.createBot,
    spatial: true,
    visibility,
  });
  const host = (await module.createHost(hostInput(directory))) as MinecraftAdapterHost;
  const lease = host.openLease({ portId: "port", scopeId: "scope" });
  const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
  await waitFor(() => run.bots.length === 1, "the bot");
  run.bots[0]!.emit("spawn");
  await initialized;
  return { host, lease };
}

test("the initial scan writes a surface through the real spatial owner and shutdown checkpoints", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-initial-"));
  const run = transport();
  try {
    const { host, lease } = await startHost(directory, run);
    await waitFor(
      () => host.readVisibilityDiagnostics().lastIngest?.ok === true,
      "the initial ingest"
    );
    const diagnostics = host.readVisibilityDiagnostics();
    assert.equal(diagnostics.enabled, true);
    assert.ok(diagnostics.scheduler);
    assert.equal(diagnostics.scheduler.starts >= 1, true);
    assert.equal(diagnostics.lastScan?.status, "complete");
    assert.equal(diagnostics.lastScan?.surfaces, 1);
    assert.equal(diagnostics.lastIngest?.surfacesAccepted, 1);
    assert.equal(diagnostics.lastContext?.dimension, "overworld");
    assert.equal(diagnostics.lastContext?.sourceEpoch, 1);
    assert.equal(diagnostics.lastSkip, null);
    assert.equal(diagnostics.lastError, null);

    const memory = host.spatialFacts as MinecraftSpatialMemory;
    const evidence = readSpatialVisionCell(memory, "overworld", {
      x: 0,
      y: 64,
      z: -1,
    });
    assert.equal(evidence.observed, true);
    if (evidence.observed) {
      assert.equal(evidence.source, "vision");
      assert.equal(evidence.state.name, "stone");
    }

    await lease.gameAdapterPort.shutdown?.();
    const closed = host.readVisibilityDiagnostics();
    assert.ok(closed.lastCheckpoint);
    assert.ok(closed.lastClose);
    assert.equal(closed.lastClose?.completed, true);
    assert.equal(closed.lastClose?.dirty, false);
    assert.equal(closed.scheduler?.started, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a body move wakes a pose scan while the sampler runs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-pose-"));
  const run = transport();
  try {
    const { host, lease } = await startHost(directory, run);
    await waitFor(
      () => host.readVisibilityDiagnostics().lastIngest?.ok === true,
      "the initial ingest"
    );
    const before = host.readVisibilityDiagnostics().scheduler?.starts ?? 0;
    run.bots[0]!.setPosition(0.5, 63, 5.5);
    run.bots[0]!.emit("move", { x: 0.5, y: 63, z: 0.5 });
    await waitFor(
      () => (host.readVisibilityDiagnostics().scheduler?.starts ?? 0) > before,
      "the pose scan"
    );
    assert.equal(host.readVisibilityDiagnostics().scheduler?.lastTrigger, "pose");
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reconnect closes the old spatial owner and resumes on the replacement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-reconnect-"));
  const run = transport();
  try {
    const { host, lease } = await startHost(directory, run);
    await waitFor(
      () => host.readVisibilityDiagnostics().lastIngest?.ok === true,
      "the first ingest"
    );
    const before = host.readVisibilityDiagnostics().scheduler?.starts ?? 0;
    run.bots[0]!.emit("end", "test-disconnect");
    await waitFor(
      () => host.readHealth().state === "disconnected",
      "the disconnect"
    );
    const reconnecting = host.reconnect();
    await waitFor(() => run.bots.length === 2, "the replacement bot");
    run.bots[1]!.emit("spawn");
    await reconnecting;
    await waitFor(
      () =>
        (host.readVisibilityDiagnostics().scheduler?.starts ?? 0) > before &&
        host.readVisibilityDiagnostics().lastIngest?.ok === true,
      "the replacement scan"
    );
    const diagnostics = host.readVisibilityDiagnostics();
    assert.ok(diagnostics.lastCheckpoint);
    assert.ok(diagnostics.lastClose);
    assert.equal(diagnostics.lastClose?.completed, true);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a dimension change rebinds the spatial source context and resumes scanning", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-dimension-"));
  const run = transport();
  try {
    const { host, lease } = await startHost(directory, run);
    await waitFor(
      () => host.readVisibilityDiagnostics().lastIngest?.ok === true,
      "the first ingest"
    );
    const before = host.readVisibilityDiagnostics().scheduler?.starts ?? 0;
    const bot = run.bots[0]!;
    bot.game = { dimension: "the_nether", minY: 0, height: 256 };
    bot.emit("game");
    bot.setPosition(0.5, 63, 5.5);
    bot.emit("move", { x: 0.5, y: 63, z: 0.5 });
    await waitFor(
      () => (host.readVisibilityDiagnostics().scheduler?.starts ?? 0) > before,
      "the dimension scan"
    );
    assert.equal(host.readVisibilityDiagnostics().lastError, null);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an unknown dimension skips the initial attempt and recovers after the world is known", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-unknown-"));
  const run = createActionTransport({
    position: { x: 0.5, y: 63, z: 0.5 },
    minY: -64,
    height: 384,
    dimension: "unknown",
    blocks: [AIR, WALL],
  });
  try {
    const { host, lease } = await startHost(directory, run);
    await waitFor(
      () => (host.readVisibilityDiagnostics().scheduler?.skipped ?? 0) >= 1,
      "the skipped attempt"
    );
    const bot = run.bots[0]!;
    bot.game = { dimension: "overworld", minY: -64, height: 384 };
    bot.emit("game");
    bot.emit("move", { x: 0.5, y: 63, z: 0.5 });
    const memory = host.spatialFacts as MinecraftSpatialMemory;
    await waitFor(
      () =>
        host.readVisibilityDiagnostics().lastIngest?.ok === true &&
        readSpatialVisionCell(memory, "overworld", { x: 0, y: 64, z: -1 })
          .observed,
      "the recovered scan"
    );
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the sampler is off by default, constructs without connecting and requires spatial", async () => {
  const run = transport();
  const module = createMinecraftAdapterModule({ createBot: run.createBot });
  assert.equal(run.bots.length, 0);
  assert.throws(() =>
    createMinecraftAdapterModule({ spatial: false, visibility: {} })
  );
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-off-"));
  try {
    const host = (await module.createHost(
      hostInput(directory)
    )) as MinecraftAdapterHost;
    const diagnostics = host.readVisibilityDiagnostics();
    assert.equal(diagnostics.enabled, false);
    assert.equal(diagnostics.scheduler, null);
    assert.equal(run.bots.length, 0);
    await host.shutdown();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("invalid visibility batch options fail at module construction", () => {
  assert.throws(() =>
    createMinecraftAdapterModule({
      spatial: true,
      visibility: { writeBatchSize: 0 },
    })
  );
  assert.throws(() =>
    createMinecraftAdapterModule({
      spatial: true,
      visibility: { writeBatchSize: 2, maxAirUpdates: 3 },
    })
  );
});

test("a visibility host that never initialized still closes its spatial owner", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-idle-"));
  const run = transport();
  try {
    const module = createMinecraftAdapterModule({
      createBot: run.createBot,
      spatial: true,
      visibility: VISIBILITY,
    });
    const host = (await module.createHost(
      hostInput(directory)
    )) as MinecraftAdapterHost;
    assert.equal(run.bots.length, 0);
    await host.shutdown();
    assert.equal(host.readVisibilityDiagnostics().lastClose?.completed, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a new lease after shutdown rebuilds the owner and resumes scanning", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-reopen-"));
  const run = transport();
  try {
    const { host, lease } = await startHost(directory, run);
    await waitFor(
      () => host.readVisibilityDiagnostics().lastIngest?.ok === true,
      "the first ingest"
    );
    await lease.gameAdapterPort.shutdown?.();
    assert.equal(host.readHealth().state, "disconnected");

    const reopened = host.openLease({ portId: "port", scopeId: "scope" });
    const initialized = reopened.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => run.bots.length === 2, "the reopened bot");
    run.bots[1]!.emit("spawn");
    await initialized;
    await waitFor(
      () => host.readVisibilityDiagnostics().scheduler?.started === true,
      "the restarted sampler"
    );
    await reopened.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a failed checkpoint and an already-closed owner report dirty instead of success", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-dirty-"));
  const run = transport();
  try {
    const { host, lease } = await startHost(directory, run);
    await waitFor(
      () => host.readVisibilityDiagnostics().lastIngest?.ok === true,
      "the initial ingest"
    );
    const memory = host.spatialFacts as MinecraftSpatialMemory;
    const direct = await memory.close();
    assert.equal(direct.dirty, true);
    await lease.gameAdapterPort.shutdown?.();
    const diagnostics = host.readVisibilityDiagnostics();
    assert.ok(diagnostics.lastPersistenceError);
    assert.equal(diagnostics.lastClose?.dirty, true);
    assert.equal(diagnostics.lastClose?.completed, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reconnect uses a distinguishable session with the same numeric epoch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-session-"));
  const run = transport();
  try {
    const { host, lease } = await startHost(directory, run);
    await waitFor(
      () => host.readVisibilityDiagnostics().lastIngest?.ok === true,
      "the first ingest"
    );
    const before = (host.spatialFacts as MinecraftSpatialMemory).readDiagnostics();
    run.bots[0]!.emit("end", "test-disconnect");
    await waitFor(
      () => host.readHealth().state === "disconnected",
      "the disconnect"
    );
    const reconnecting = host.reconnect();
    await waitFor(() => run.bots.length === 2, "the replacement bot");
    run.bots[1]!.emit("spawn");
    await reconnecting;
    const after = (host.spatialFacts as MinecraftSpatialMemory).readDiagnostics();
    assert.equal(after.sourceEpoch, before.sourceEpoch);
    assert.notEqual(after.sessionId, before.sessionId);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a dimension change ingests the new dimension, not only restarts timing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-dim-ingest-"));
  const run = transport();
  try {
    const { host, lease } = await startHost(directory, run);
    await waitFor(
      () => host.readVisibilityDiagnostics().lastIngest?.ok === true,
      "the first ingest"
    );
    const memory = host.spatialFacts as MinecraftSpatialMemory;
    const bot = run.bots[0]!;
    bot.game = { dimension: "the_nether", minY: 0, height: 256 };
    bot.emit("game");
    bot.emit("move", { x: 0.5, y: 63, z: 0.5 });
    await waitFor(
      () =>
        readSpatialVisionCell(memory, "the_nether", { x: 0, y: 64, z: -1 })
          .observed,
      "the dimension ingest"
    );
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("construction writes no host data, and visibility-off reconnect rotates its spatial owner", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-io-"));
  const run = transport();
  let host: MinecraftAdapterHost | undefined;
  try {
    const module = createMinecraftAdapterModule({
      createBot: run.createBot,
      spatial: true,
    });
    host = (await module.createHost(
      hostInput(directory)
    )) as MinecraftAdapterHost;
    assert.deepEqual(await readdir(directory), []);
    const lease = host.openLease({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => run.bots.length === 1, "the bot");
    run.bots[0]!.emit("spawn");
    await initialized;
    const spatial = host.spatialFacts;
    assert.ok(spatial);
    run.bots[0]!.emit("end", "test-disconnect");
    await waitFor(
      () => host!.readHealth().state === "disconnected",
      "the disconnect"
    );
    const reconnecting = host.reconnect();
    await waitFor(() => run.bots.length === 2, "the replacement bot");
    run.bots[1]!.emit("spawn");
    await reconnecting;
    assert.ok(host.spatialFacts);
    assert.notEqual(host.spatialFacts, spatial);
    const reconnectedIdentity = host.readSpatialIdentity?.("overworld");
    assert.ok(reconnectedIdentity);
    const described = await host.spatialFacts.describe(
      { scope: reconnectedIdentity.scope },
      {
        scope: { type: "world", worldId: reconnectedIdentity.binding.worldId },
        spatialScope: reconnectedIdentity.scope,
      }
    );
    assert.equal(described.spaces[0]?.spaceId, "overworld");
    await lease.gameAdapterPort.shutdown?.();
    assert.equal(host.readVisibilityDiagnostics().lastCheckpoint, null);
  } finally {
    await host?.shutdown().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

test("shutdown during the initial attempt still waits and closes cleanly", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-shutdown-race-"));
  const run = transport();
  try {
    const heavy: MinecraftVisibilityModuleOptions = {
      ...VISIBILITY,
      scan: {
        gridColumns: 48,
        gridRows: 27,
        maxPlannedRays: 1296,
        maxDistance: 16,
        sliceBudgetMs: 1,
        softDeadlineMs: 1_000,
      },
      schedule: {
        coalesceWindowMs: 10,
        minScanIntervalMs: 20,
        idleRescanMs: 5_000,
      },
    };
    const module = createMinecraftAdapterModule({
      createBot: run.createBot,
      spatial: true,
      visibility: heavy,
    });
    const host = (await module.createHost(
      hostInput(directory)
    )) as MinecraftAdapterHost;
    const lease = host.openLease({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => run.bots.length === 1, "the bot");
    run.bots[0]!.emit("spawn");
    await initialized;
    await lease.gameAdapterPort.shutdown?.();
    const diagnostics = host.readVisibilityDiagnostics();
    assert.ok(diagnostics.lastCheckpoint);
    assert.ok(diagnostics.lastClose);
    assert.equal(diagnostics.lastClose?.completed, true);
    assert.equal(diagnostics.scheduler?.started, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a dimension change during a heavy initial scan aborts it and ingests the new dimension", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visibility-host-dim-race-"));
  const run = transport();
  try {
    const heavy: MinecraftVisibilityModuleOptions = {
      ...VISIBILITY,
      scan: {
        gridColumns: 48,
        gridRows: 27,
        maxPlannedRays: 1296,
        maxDistance: 16,
        sliceBudgetMs: 1,
        softDeadlineMs: 1_000,
      },
    };
    const module = createMinecraftAdapterModule({
      createBot: run.createBot,
      spatial: true,
      visibility: heavy,
    });
    const host = (await module.createHost(
      hostInput(directory)
    )) as MinecraftAdapterHost;
    const lease = host.openLease({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => run.bots.length === 1, "the bot");
    const bot = run.bots[0]!;
    bot.emit("spawn");
    await initialized;
    bot.game = { dimension: "the_nether", minY: 0, height: 256 };
    bot.emit("game");
    bot.emit("move", { x: 0.5, y: 63, z: 0.5 });
    const memory = host.spatialFacts as MinecraftSpatialMemory;
    await waitFor(
      () =>
        readSpatialVisionCell(memory, "the_nether", { x: 0, y: 64, z: -1 })
          .observed,
      "the new-dimension ingest"
    );
    assert.equal(host.readVisibilityDiagnostics().lastPersistenceError, null);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
